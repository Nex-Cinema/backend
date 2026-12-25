import request from 'supertest';
import {
  PhuongThucThanhToan,
  TrangThaiGheSuatChieu,
  TrangThaiGiaoDich,
  TrangThaiPhieuDatVe,
} from '@prisma/client';
import app from '../../src/app';
import prisma from '../../src/config/prisma';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';
import { processPaymentConfirmation } from '../../src/modules/billing/payment/payment.service';
import { reservePaymentAttemptTx } from '../../src/modules/billing/payment/payment.repository';
import {
  cleanupTestData,
  createTestAdmin,
  createTestCustomer,
  createTestMovie,
  loginAndGetToken,
} from '../helpers';

const futureWall = (hoursAhead: number) =>
  toCinemaWallClockDate(new Date(Date.now() + hoursAhead * 60 * 60 * 1000));

const dateOnlyUtc = (wallDate: Date) =>
  new Date(`${wallDate.toISOString().slice(0, 10)}T00:00:00.000Z`);

const timeOnlyUtc = (wallDate: Date) =>
  new Date(`1970-01-01T${wallDate.toISOString().slice(11, 16)}:00.000Z`);

describe('Final Pre-merge Hardening Concurrency & Regression Tests (MySQL 8.4)', () => {
  let admin1Token: string;
  let admin2Token: string;
  let customerToken: string;
  let customerAccountId: string;
  let customerId: string;

  beforeAll(async () => {
    await cleanupTestData();
    await createTestAdmin('hc_admin_1', 'password123');
    await createTestAdmin('hc_admin_2', 'password123');
    const custAccount = await createTestCustomer('hc_customer', 'password123');
    customerAccountId = custAccount.MaTaiKhoan;
    const customer = await prisma.khachHang.findUniqueOrThrow({
      where: { MaTaiKhoan: customerAccountId },
    });
    customerId = customer.MaKhachHang;

    admin1Token = await loginAndGetToken(app, 'hc_admin_1', 'password123');
    admin2Token = await loginAndGetToken(app, 'hc_admin_2', 'password123');
    customerToken = await loginAndGetToken(app, 'hc_customer', 'password123');
  }, 30000);

  afterAll(async () => {
    await cleanupTestData();
    await prisma.$disconnect();
  }, 30000);

  const seedRoomAndMovies = async () => {
    const startWall = futureWall(48);
    const releaseStart = new Date(`${new Date(startWall.getTime() - 2 * 86400000).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const releaseEnd = new Date(`${new Date(startWall.getTime() + 10 * 86400000).toISOString().slice(0, 10)}T00:00:00.000Z`);

    const shortMovie = await createTestMovie({
      TenPhim: `Short Movie ${Date.now()}`,
      ThoiLuong: 90,
      NgayKhoiChieu: releaseStart,
      NgayKetThuc: releaseEnd,
    });
    const longMovie = await createTestMovie({
      TenPhim: `Long Movie ${Date.now()}`,
      ThoiLuong: 150,
      NgayKhoiChieu: releaseStart,
      NgayKetThuc: releaseEnd,
    });
    const soDo = await prisma.soDoGhe.create({
      data: { TenSoDo: 'HC 1x4', SoHang: 1, SoCot: 4 },
    });
    const loaiPhong = await prisma.loaiPhong.create({
      data: { TenLoaiPhong: 'HC Standard', PhuThu: 5000 },
    });
    const room = await prisma.phongChieu.create({
      data: { TenPhong: `HC Room ${Math.random().toString(36).slice(2, 6)}`, MaLoaiPhong: loaiPhong.MaLoaiPhong, MaSoDo: soDo.MaSoDo },
    });
    const loaiGhe = await prisma.loaiGhe.create({
      data: { TenLoaiGhe: 'HC Normal', PhuThu: 0 },
    });
    const loaiNgay = await prisma.loaiNgay.create({
      data: { TenLoaiNgay: 'HC Weekday', PhuThu: 5000 },
    });
    await prisma.ghe.createMany({
      data: [1, 2, 3, 4].map((col) => ({
        ViTriDay: 'A',
        ViTriCot: col,
        DoRongCot: 1,
        SucChua: 1,
        MaPhong: room.MaPhong,
        MaLoaiGhe: loaiGhe.MaLoaiGhe,
        KhaDung: true,
      })),
    });

    return { startWall, shortMovie, longMovie, room, loaiNgay };
  };

  const createShowtimeWithSeats = async (
    movieId: string,
    roomId: string,
    dayTypeId: string,
    startWall: Date,
    basePrice = 80000,
    khaDung = true,
  ) => {
    const sc = await prisma.suatChieu.create({
      data: {
        MaPhim: movieId,
        MaPhong: roomId,
        MaLoaiNgay: dayTypeId,
        NgayChieu: dateOnlyUtc(startWall),
        GioChieu: timeOnlyUtc(startWall),
        GiaVeGoc: basePrice,
        KhaDung: khaDung,
      },
    });
    const roomSeats = await prisma.ghe.findMany({
      where: { MaPhong: roomId, KhaDung: true },
      orderBy: [{ ViTriDay: 'asc' }, { ViTriCot: 'asc' }],
    });
    await prisma.gheSuatChieu.createMany({
      data: roomSeats.map((s) => ({
        MaSuatChieu: sc.MaSuatChieu,
        MaGhe: s.MaGhe,
        TrangThai: TrangThaiGheSuatChieu.TRONG,
        GiaVe: basePrice + 10000,
        KhaDung: true,
      })),
    });
    const showtimeSeats = await prisma.gheSuatChieu.findMany({
      where: { MaSuatChieu: sc.MaSuatChieu },
      include: { Ghe: true },
      orderBy: [{ Ghe: { ViTriDay: 'asc' } }, { Ghe: { ViTriCot: 'asc' } }],
    });
    return { showtime: sc, seats: showtimeSeats };
  };

  it('1. Two admins concurrently creating overlapping showtimes allow strictly one (201 vs 400)', async () => {
    const { startWall, shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const dayStr = startWall.toISOString().slice(0, 10);
    const payload = {
      MaPhim: shortMovie.MaPhim,
      MaPhong: room.MaPhong,
      MaLoaiNgay: loaiNgay.MaLoaiNgay,
      NgayChieu: `${dayStr}T00:00:00.000Z`,
      GioChieu: `${dayStr}T14:00:00.000Z`,
      GiaVeGoc: 80000,
      KhaDung: true,
    };

    const [r1, r2] = await Promise.all([
      request(app).post('/api/v1/admin/suat-chieu').set('Authorization', `Bearer ${admin1Token}`).send(payload),
      request(app).post('/api/v1/admin/suat-chieu').set('Authorization', `Bearer ${admin2Token}`).send({
        ...payload,
        GioChieu: `${dayStr}T14:30:00.000Z`,
      }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([201, 400]);
    const rows = await prisma.suatChieu.findMany({ where: { MaPhong: room.MaPhong } });
    expect(rows).toHaveLength(1);
  }, 20000);

  it('2. Admin editing price concurrently while Customer holds seats serializes cleanly without deadlock', async () => {
    const { startWall, shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const { showtime, seats } = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, startWall, 80000);

    const [adminRes, holdRes] = await Promise.all([
      request(app)
        .put(`/api/v1/admin/suat-chieu/${showtime.MaSuatChieu}`)
        .set('Authorization', `Bearer ${admin1Token}`)
        .send({ GiaVeGoc: 120000 }),
      request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          MaSuatChieu: showtime.MaSuatChieu,
          DanhSachMaGheSuatChieu: [seats[0].MaGheSuatChieu, seats[1].MaGheSuatChieu],
        }),
    ]);

    expect(holdRes.status).toBe(200);
    expect([200, 400]).toContain(adminRes.status);

    const updatedSeats = await prisma.gheSuatChieu.findMany({ where: { MaSuatChieu: showtime.MaSuatChieu } });
    const heldCount = updatedSeats.filter((s) => s.TrangThai === 'DANG_GIU').length;
    expect(heldCount).toBe(2);

    if (adminRes.status === 200) {
      // Admin committed price update before customer hold -> every seat has new price (120k + 5k + 5k = 130k)
      expect(updatedSeats.every((s) => Number(s.GiaVe) === 130000)).toBe(true);
    } else {
      // Customer held first -> admin rejected and original price (90k) remained intact
      expect(updatedSeats.every((s) => Number(s.GiaVe) === 90000)).toBe(true);
    }
  }, 20000);

  it('3. Admin disabling or deleting showtime concurrently while Customer holds seats never leaves disabled+held state', async () => {
    const { startWall, shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const sDisable = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, startWall);

    const [disableRes, holdRes1] = await Promise.all([
      request(app)
        .put(`/api/v1/admin/suat-chieu/${sDisable.showtime.MaSuatChieu}`)
        .set('Authorization', `Bearer ${admin1Token}`)
        .send({ KhaDung: false }),
      request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          MaSuatChieu: sDisable.showtime.MaSuatChieu,
          DanhSachMaGheSuatChieu: [sDisable.seats[0].MaGheSuatChieu, sDisable.seats[1].MaGheSuatChieu],
        }),
    ]);

    expect(disableRes.status).not.toBe(500);
    expect(holdRes1.status).not.toBe(500);
    const afterDisableSc = await prisma.suatChieu.findUniqueOrThrow({ where: { MaSuatChieu: sDisable.showtime.MaSuatChieu } });
    const afterDisableHolds = await prisma.gheSuatChieu.count({
      where: { MaSuatChieu: sDisable.showtime.MaSuatChieu, TrangThai: 'DANG_GIU' },
    });
    if (disableRes.status === 200) {
      expect([400, 404]).toContain(holdRes1.status);
      expect(afterDisableSc.KhaDung).toBe(false);
      expect(afterDisableHolds).toBe(0);
    } else {
      expect(holdRes1.status).toBe(200);
      expect(disableRes.status).toBe(400);
      expect(afterDisableSc.KhaDung).toBe(true);
      expect(afterDisableHolds).toBe(2);
    }

    // Delete vs Hold
    const start2 = new Date(startWall.getTime() + 4 * 60 * 60 * 1000);
    const sDelete = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, start2);

    const [deleteRes, holdRes2] = await Promise.all([
      request(app)
        .delete(`/api/v1/admin/suat-chieu/${sDelete.showtime.MaSuatChieu}`)
        .set('Authorization', `Bearer ${admin1Token}`),
      request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          MaSuatChieu: sDelete.showtime.MaSuatChieu,
          DanhSachMaGheSuatChieu: [sDelete.seats[0].MaGheSuatChieu, sDelete.seats[1].MaGheSuatChieu],
        }),
    ]);

    expect(deleteRes.status).not.toBe(500);
    expect(holdRes2.status).not.toBe(500);
    const maybeDeleted = await prisma.suatChieu.findUnique({ where: { MaSuatChieu: sDelete.showtime.MaSuatChieu } });
    const remainingSeats = await prisma.gheSuatChieu.count({ where: { MaSuatChieu: sDelete.showtime.MaSuatChieu } });
    if (deleteRes.status === 200) {
      expect([400, 404]).toContain(holdRes2.status);
      expect(maybeDeleted).toBeNull();
      expect(remainingSeats).toBe(0);
    } else {
      expect(holdRes2.status).toBe(200);
      expect(deleteRes.status).toBe(400);
      expect(maybeDeleted?.KhaDung).toBe(true);
      const heldAfterDeleteFail = await prisma.gheSuatChieu.count({
        where: { MaSuatChieu: sDelete.showtime.MaSuatChieu, TrangThai: 'DANG_GIU' },
      });
      expect(heldAfterDeleteFail).toBe(2);
    }
  }, 25000);

  it('4. Two admins concurrently changing movie (longer ThoiLuong) and start time use fresh tx data and prevent overlap (REV-03)', async () => {
    const { startWall, shortMovie, longMovie, room, loaiNgay } = await seedRoomAndMovies();
    const dayStr = startWall.toISOString().slice(0, 10);
    const sc1Start = new Date(`${dayStr}T10:00:00.000Z`);
    const sc2Start = new Date(`${dayStr}T13:00:00.000Z`); // gap allows shortMovie@11:00 (ends 12:30), NOT longMovie@11:00 (ends 13:30)

    const { showtime: sc1 } = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, sc1Start);
    await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, sc2Start);

    const [movieRes, timeRes] = await Promise.all([
      request(app)
        .put(`/api/v1/admin/suat-chieu/${sc1.MaSuatChieu}`)
        .set('Authorization', `Bearer ${admin1Token}`)
        .send({ MaPhim: longMovie.MaPhim }),
      request(app)
        .put(`/api/v1/admin/suat-chieu/${sc1.MaSuatChieu}`)
        .set('Authorization', `Bearer ${admin2Token}`)
        .send({ GioChieu: `${dayStr}T11:00:00.000Z` }),
    ]);

    expect([200, 400]).toContain(movieRes.status);
    expect([200, 400]).toContain(timeRes.status);

    const finalSc1 = await prisma.suatChieu.findUniqueOrThrow({
      where: { MaSuatChieu: sc1.MaSuatChieu },
      include: { Phim: true },
    });
    const endMinutesFromMidnight =
      Number(finalSc1.GioChieu.toISOString().slice(11, 13)) * 60 +
      Number(finalSc1.GioChieu.toISOString().slice(14, 16)) +
      finalSc1.Phim.ThoiLuong;
    // Must NEVER overlap sc2 starting at 13:00 (780 minutes)
    expect(endMinutesFromMidnight).toBeLessThanOrEqual(13 * 60);
  }, 20000);

  it('5. Customer cannot checkout on a disabled showtime (KhaDung = false) (REV-02)', async () => {
    const { startWall, shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const { showtime, seats } = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, startWall, 80000, true);

    const holdRes = await request(app)
      .post('/api/v1/dat-ve/giu-ghe')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        MaSuatChieu: showtime.MaSuatChieu,
        DanhSachMaGheSuatChieu: [seats[0].MaGheSuatChieu, seats[1].MaGheSuatChieu],
      });
    expect(holdRes.status).toBe(200);

    // Force-disable showtime directly to simulate post-hold lock
    await prisma.suatChieu.update({
      where: { MaSuatChieu: showtime.MaSuatChieu },
      data: { KhaDung: false },
    });

    const checkoutRes = await request(app)
      .post('/api/v1/dat-ve/thanh-toan')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        MaSuatChieu: showtime.MaSuatChieu,
        DanhSachMaGheSuatChieu: [seats[0].MaGheSuatChieu, seats[1].MaGheSuatChieu],
        PhuongThucThanhToan: 'VNPAY',
      });
    expect(checkoutRes.status).toBe(400);
    expect(checkoutRes.body.message).toContain('tạm khóa');

    const pendingCount = await prisma.phieuDatVe.count({
      where: { ChiTietDatVes: { some: { GheSuatChieu: { MaSuatChieu: showtime.MaSuatChieu } } } },
    });
    expect(pendingCount).toBe(0);
  }, 20000);

  it('6. Customer resumes checkout reusing existing MaPhieuDat without creating duplicate booking', async () => {
    const { startWall, shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const { showtime, seats } = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, startWall);

    const holdRes = await request(app)
      .post('/api/v1/dat-ve/giu-ghe')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        MaSuatChieu: showtime.MaSuatChieu,
        DanhSachMaGheSuatChieu: [seats[0].MaGheSuatChieu, seats[1].MaGheSuatChieu],
      });
    expect(holdRes.status).toBe(200);

    const payload = {
      MaSuatChieu: showtime.MaSuatChieu,
      DanhSachMaGheSuatChieu: [seats[0].MaGheSuatChieu, seats[1].MaGheSuatChieu],
      PhuongThucThanhToan: 'PAYOS',
    };
    const first = await request(app)
      .post('/api/v1/dat-ve/thanh-toan')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-resume-hc-1')
      .send(payload);
    const second = await request(app)
      .post('/api/v1/dat-ve/thanh-toan')
      .set('Authorization', `Bearer ${customerToken}`)
      .send(payload);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.data.MaPhieuDat).toBe(first.body.data.MaPhieuDat);

    const bookingCount = await prisma.phieuDatVe.count({
      where: { ChiTietDatVes: { some: { GheSuatChieu: { MaSuatChieu: showtime.MaSuatChieu } } } },
    });
    expect(bookingCount).toBe(1);
  }, 20000);

  it('7. Customer can cancel pending booking with < 30s remaining (e.g. 15s left) (REV-04)', async () => {
    const { startWall, shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const { showtime, seats } = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, startWall);
    const soonExpire = new Date(Date.now() + 15 * 1000);

    await prisma.gheSuatChieu.update({
      where: { MaGheSuatChieu: seats[0].MaGheSuatChieu },
      data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customerAccountId, ThoiGianGiuGhe: soonExpire },
    });
    const booking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: customerId,
        TongTien: 90000,
        TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
        HetHanLuc: soonExpire,
        ChiTietDatVes: { create: [{ MaGheSuatChieu: seats[0].MaGheSuatChieu, GiaVe: 90000 }] },
        GiaoDichs: {
          create: [{
            PhuongThuc: PhuongThucThanhToan.PAYOS,
            SoTien: 90000,
            TrangThai: TrangThaiGiaoDich.CHO_XU_LY,
          }],
        },
      },
    });

    const cancelRes = await request(app)
      .post(`/api/v1/dat-ve/${booking.MaPhieuDat}/huy`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({});
    expect(cancelRes.status).toBe(200);

    const [updatedBooking, updatedSeat, updatedTx] = await Promise.all([
      prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: booking.MaPhieuDat } }),
      prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: seats[0].MaGheSuatChieu } }),
      prisma.giaoDich.findFirstOrThrow({ where: { MaPhieuDat: booking.MaPhieuDat } }),
    ]);
    expect(updatedBooking.TrangThai).toBe('DA_HUY');
    expect(updatedSeat.TrangThai).toBe('TRONG');
    expect(updatedTx.TrangThai).toBe('THAT_BAI');
  }, 20000);

  it('8. Concurrent cancel vs payment confirmation resolves deterministically with zero deadlock', async () => {
    const { startWall, shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const { seats } = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, startWall);
    const expireAt = new Date(Date.now() + 5 * 60 * 1000);

    await prisma.gheSuatChieu.update({
      where: { MaGheSuatChieu: seats[0].MaGheSuatChieu },
      data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customerAccountId, ThoiGianGiuGhe: expireAt },
    });
    const booking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: customerId,
        TongTien: 90000,
        TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
        HetHanLuc: expireAt,
        ChiTietDatVes: { create: [{ MaGheSuatChieu: seats[0].MaGheSuatChieu, GiaVe: 90000 }] },
        GiaoDichs: {
          create: [{
            PhuongThuc: PhuongThucThanhToan.VNPAY,
            SoTien: 90000,
            TrangThai: TrangThaiGiaoDich.CHO_XU_LY,
          }],
        },
      },
      include: { GiaoDichs: true },
    });

    const [cancelRes, confirmRes] = await Promise.all([
      request(app)
        .post(`/api/v1/dat-ve/${booking.MaPhieuDat}/huy`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({}),
      processPaymentConfirmation({
        maGiaoDich: booking.GiaoDichs[0].MaGiaoDich,
        isSuccess: true,
        maTaiKhoan: customerAccountId,
        now: new Date(),
      }),
    ]);

    const finalBooking = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: booking.MaPhieuDat } });
    const finalSeat = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: seats[0].MaGheSuatChieu } });

    if (confirmRes.outcome === 'CONFIRMED') {
      expect(cancelRes.status).toBe(400);
      expect(finalBooking.TrangThai).toBe('DA_THANH_TOAN');
      expect(finalSeat.TrangThai).toBe('DA_DAT');
    } else {
      expect(confirmRes.outcome).toBe('LATE_PAYMENT_REFUND_CREATED');
      expect(cancelRes.status).toBe(200);
      expect(finalBooking.TrangThai).toBe('DA_HUY');
      expect(finalSeat.TrangThai).toBe('TRONG');
      const autoRefund = await prisma.lichSuHoanTien.findFirst({
        where: { MaGiaoDich: booking.GiaoDichs[0].MaGiaoDich },
      });
      expect(autoRefund?.TrangThai).toBe('CHO_XU_LY');
    }
  }, 20000);

  it('9. Check-in succeeds for valid booking that also has a duplicate THANH_CONG payment with pending refund (NC-01, NC-09)', async () => {
    const { shortMovie, room, loaiNgay } = await seedRoomAndMovies();
    const soonStart = futureWall(0.3); // ~18 min ahead (inside 30-min check-in window)
    const { seats } = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, soonStart);

    await prisma.gheSuatChieu.update({
      where: { MaGheSuatChieu: seats[0].MaGheSuatChieu },
      data: { TrangThai: 'DA_DAT' },
    });
    const booking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: customerId,
        TongTien: 90000,
        TrangThai: TrangThaiPhieuDatVe.DA_THANH_TOAN,
        ChiTietDatVes: { create: [{ MaGheSuatChieu: seats[0].MaGheSuatChieu, GiaVe: 90000 }] },
      },
    });
    await prisma.giaoDich.create({
      data: {
        MaPhieuDat: booking.MaPhieuDat,
        PhuongThuc: PhuongThucThanhToan.PAYOS,
        SoTien: 90000,
        TrangThai: TrangThaiGiaoDich.THANH_CONG,
      },
    });
    const duplicateTx = await prisma.giaoDich.create({
      data: {
        MaPhieuDat: booking.MaPhieuDat,
        PhuongThuc: PhuongThucThanhToan.VNPAY,
        SoTien: 90000,
        TrangThai: TrangThaiGiaoDich.THANH_CONG,
      },
    });
    await prisma.lichSuHoanTien.create({
      data: {
        MaGiaoDich: duplicateTx.MaGiaoDich,
        SoTienHoan: 90000,
        LyDo: 'Thanh toán trùng cho phiếu đặt vé đã được thanh toán - cần hoàn tiền thủ công',
        TrangThai: 'CHO_XU_LY',
      },
    });

    const checkInRes = await request(app)
      .post('/api/v1/admin/admission/check-in')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ QRPayload: `QR_${booking.MaPhieuDat}` });

    expect(checkInRes.status).toBe(200);
    expect(checkInRes.body.data.DaCheckIn).toBe(true);
    expect(checkInRes.body.data.SoNguoi).toBe(1);
    expect(checkInRes.body.data.DanhSachGhe).toEqual(['A1']);
    expect(checkInRes.body.data.Phim.TenPhim).toBe(shortMovie.TenPhim);
    expect(checkInRes.body.data.PhongChieu.TenPhong).toBe(room.TenPhong);
  }, 20000);

  it('10. Rejects creating or reusing PayOS/VNPay payment links when showtime started or disabled, even with valid hold TTL (REV-07)', async () => {
    const { shortMovie, room, loaiNgay, startWall } = await seedRoomAndMovies();
    const holdUntil = new Date(Date.now() + 5 * 60 * 1000);
    const customerScope = { type: 'CUSTOMER' as const, maKhachHang: customerId, maTaiKhoan: customerAccountId };

    // Case A: showtime already started (-5 min), active hold & reusable PaymentUrl still valid
    const startedWall = futureWall(-5 / 60);
    const startedSc = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, startedWall, 80000, true);
    await prisma.gheSuatChieu.update({
      where: { MaGheSuatChieu: startedSc.seats[0].MaGheSuatChieu },
      data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customerAccountId, ThoiGianGiuGhe: holdUntil },
    });
    const startedBooking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: customerId,
        TongTien: 90000,
        TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
        HetHanLuc: holdUntil,
        ChiTietDatVes: { create: [{ MaGheSuatChieu: startedSc.seats[0].MaGheSuatChieu, GiaVe: 90000 }] },
        GiaoDichs: {
          create: [{
            PhuongThuc: PhuongThucThanhToan.PAYOS,
            SoTien: 90000,
            TrangThai: TrangThaiGiaoDich.CHO_XU_LY,
            PaymentUrl: 'https://pay.example.com/active',
            MaGiaoDichNgoai: '123456',
            HetHanLuc: holdUntil,
          }],
        },
      },
    });
    await expect(reservePaymentAttemptTx(startedBooking.MaPhieuDat, 'PAYOS', customerScope)).rejects.toThrow('đã bắt đầu');
    await expect(reservePaymentAttemptTx(startedBooking.MaPhieuDat, 'VNPAY', customerScope)).rejects.toThrow('đã bắt đầu');

    // Case B: future showtime disabled (KhaDung = false), active hold still valid
    const disabledSc = await createShowtimeWithSeats(shortMovie.MaPhim, room.MaPhong, loaiNgay.MaLoaiNgay, new Date(startWall.getTime() + 6 * 3600000), 80000, false);
    await prisma.gheSuatChieu.update({
      where: { MaGheSuatChieu: disabledSc.seats[0].MaGheSuatChieu },
      data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customerAccountId, ThoiGianGiuGhe: holdUntil },
    });
    const disabledBooking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: customerId,
        TongTien: 90000,
        TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
        HetHanLuc: holdUntil,
        ChiTietDatVes: { create: [{ MaGheSuatChieu: disabledSc.seats[0].MaGheSuatChieu, GiaVe: 90000 }] },
        GiaoDichs: {
          create: [{
            PhuongThuc: PhuongThucThanhToan.VNPAY,
            SoTien: 90000,
            TrangThai: TrangThaiGiaoDich.CHO_XU_LY,
            PaymentUrl: 'https://vnpay.example.com/active',
            MaGiaoDichNgoai: 'vnp-123',
            HetHanLuc: holdUntil,
          }],
        },
      },
    });
    await expect(reservePaymentAttemptTx(disabledBooking.MaPhieuDat, 'PAYOS', customerScope)).rejects.toThrow('tạm khóa');
    await expect(reservePaymentAttemptTx(disabledBooking.MaPhieuDat, 'VNPAY', customerScope)).rejects.toThrow('tạm khóa');
  }, 20000);
});
