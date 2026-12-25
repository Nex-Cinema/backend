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
import { runReleaseExpiredSeatHolds } from '../../src/jobs/releaseExpiredSeatHolds.job';
import { bookingDomainService } from '../../src/modules/booking';
import {
  MAX_SEATS_PER_BOOKING,
  REFUND_CUTOFF_MINUTES,
} from '../../src/shared/booking.constants';
import {
  cleanupTestData,
  createTestAdmin,
  createTestCustomer,
  createTestMovie,
  loginAndGetToken,
} from '../helpers';

interface SeededShowtimeContext {
  showtimeId: string;
  seats: Array<{ id: string; gheId: string; label: string }>;
  roomDisabledGheId: string;
}

describe('Booking concurrency, idempotency, domain contract & BAO_TRI integration tests', () => {
  let adminToken: string;
  let adminAccountId: string;
  let customer1Token: string;
  let customer2Token: string;
  let customer1AccountId: string;
  let customer1Id: string;
  let customer2AccountId: string;

  beforeAll(async () => {
    await cleanupTestData();
    const admin = await createTestAdmin('conc_admin', 'password123');
    const acc1 = await createTestCustomer('conc_customer_1', 'password123');
    const acc2 = await createTestCustomer('conc_customer_2', 'password123');

    adminAccountId = admin.MaTaiKhoan;
    customer1AccountId = acc1.MaTaiKhoan;
    customer2AccountId = acc2.MaTaiKhoan;

    const cust1 = await prisma.khachHang.findUniqueOrThrow({
      where: { MaTaiKhoan: acc1.MaTaiKhoan },
    });
    customer1Id = cust1.MaKhachHang;

    adminToken = await loginAndGetToken(app, 'conc_admin', 'password123');
    customer1Token = await loginAndGetToken(app, 'conc_customer_1', 'password123');
    customer2Token = await loginAndGetToken(app, 'conc_customer_2', 'password123');
  });

  afterAll(async () => {
    await cleanupTestData();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.cauHinhVanHanh.upsert({
      where: { Id: 1 },
      update: { ThoiGianGiuGhePhut: 10 },
      create: { Id: 1, ThoiGianGiuGhePhut: 10 },
    });
    await prisma.lichSuHoanTien.deleteMany({});
    await prisma.giaoDich.deleteMany({});
    await prisma.chiTietDatVe.deleteMany({});
    await prisma.phieuDatVe.deleteMany({});
    await prisma.gheSuatChieu.deleteMany({});
    await prisma.suatChieu.deleteMany({});
    await prisma.ghe.deleteMany({});
    await prisma.phongChieu.deleteMany({});
    await prisma.loaiGhe.deleteMany({});
    await prisma.loaiPhong.deleteMany({});
    await prisma.soDoGhe.deleteMany({});
    await prisma.loaiNgay.deleteMany({});
    await prisma.phim.deleteMany({});
  });

  const seedShowtime = async (
    colCount = 10,
    startOffsetMinutes = 180,
    withRoomDisabledLastSeat = false,
  ): Promise<SeededShowtimeContext> => {
    const movie = await createTestMovie({ TenPhim: 'Concurrency Movie', ThoiLuong: 120 });
    const soDo = await prisma.soDoGhe.create({
      data: { TenSoDo: `Layout 1x${colCount}`, SoHang: 1, SoCot: colCount },
    });
    const loaiPhong = await prisma.loaiPhong.create({ data: { TenLoaiPhong: '2D', PhuThu: 10000 } });
    const phong = await prisma.phongChieu.create({
      data: { TenPhong: 'Room C', MaLoaiPhong: loaiPhong.MaLoaiPhong, MaSoDo: soDo.MaSoDo },
    });
    const loaiNgay = await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Weekday', PhuThu: 5000 } });
    const loaiGhe = await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Standard', PhuThu: 5000 } });

    const startAt = toCinemaWallClockDate(new Date(Date.now() + startOffsetMinutes * 60 * 1000));
    const showtime = await prisma.suatChieu.create({
      data: {
        MaPhim: movie.MaPhim,
        MaPhong: phong.MaPhong,
        MaLoaiNgay: loaiNgay.MaLoaiNgay,
        NgayChieu: startAt,
        GioChieu: startAt,
        GiaVeGoc: 60000,
      },
    });

    const seats: Array<{ id: string; gheId: string; label: string }> = [];
    let roomDisabledGheId = '';

    for (let col = 1; col <= colCount; col += 1) {
      const isDisabled = withRoomDisabledLastSeat && col === colCount;
      const ghe = await prisma.ghe.create({
        data: {
          ViTriDay: 'A',
          ViTriCot: col,
          MaPhong: phong.MaPhong,
          MaLoaiGhe: loaiGhe.MaLoaiGhe,
          KhaDung: !isDisabled,
        },
      });
      if (isDisabled) {
        roomDisabledGheId = ghe.MaGhe;
        continue;
      }

      const gsc = await prisma.gheSuatChieu.create({
        data: {
          MaSuatChieu: showtime.MaSuatChieu,
          MaGhe: ghe.MaGhe,
          TrangThai: TrangThaiGheSuatChieu.TRONG,
          GiaVe: 80000,
        },
      });
      seats.push({ id: gsc.MaGheSuatChieu, gheId: ghe.MaGhe, label: `A${col}` });
    }

    return { showtimeId: showtime.MaSuatChieu, seats, roomDisabledGheId };
  };

  describe('1-2. Concurrent seat holding & deadlock prevention', () => {
    it('allows strictly one of two concurrent users holding the same seat', async () => {
      const { showtimeId, seats } = await seedShowtime(4);
      const [s1] = seats;

      const responses = await Promise.all([
        request(app)
          .post('/api/v1/dat-ve/giu-ghe')
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id] }),
        request(app)
          .post('/api/v1/dat-ve/giu-ghe')
          .set('Authorization', `Bearer ${customer2Token}`)
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id] }),
      ]);

      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 400]);

      const heldSeat = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: s1.id } });
      expect(heldSeat.TrangThai).toBe('DANG_GIU');
      expect([customer1AccountId, customer2AccountId]).toContain(heldSeat.MaTaiKhoanGiu);
    });

    it('prevents deadlock when two users concurrently hold crossed seat orders [A1, A2] vs [A2, A1]', async () => {
      const { showtimeId, seats } = await seedShowtime(4);
      const [s1, s2] = seats;

      const responses = await Promise.all([
        request(app)
          .post('/api/v1/dat-ve/giu-ghe')
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id] }),
        request(app)
          .post('/api/v1/dat-ve/giu-ghe')
          .set('Authorization', `Bearer ${customer2Token}`)
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s2.id, s1.id] }),
      ]);

      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 400]);
    });
  });

  describe('3-6. Checkout idempotency, 409 conflicts, Zod limits, Seat Gap & huyGiuGhe sync', () => {
    it('creates only one CHO_THANH_TOAN booking on concurrent double-click with the same Idempotency-Key', async () => {
      const { showtimeId, seats } = await seedShowtime(4);
      const [s1, s2] = seats;

      await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id] })
        .expect(200);

      const withKeyResponses = await Promise.all([
        request(app)
          .post('/api/v1/dat-ve/thanh-toan')
          .set('Authorization', `Bearer ${customer1Token}`)
          .set('Idempotency-Key', 'idem-double-click')
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id], PhuongThucThanhToan: 'PAYOS' }),
        request(app)
          .post('/api/v1/dat-ve/thanh-toan')
          .set('Authorization', `Bearer ${customer1Token}`)
          .set('Idempotency-Key', 'idem-double-click')
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s2.id, s1.id], PhuongThucThanhToan: 'PAYOS' }),
      ]);

      expect(withKeyResponses.map((r) => r.status)).toEqual([200, 200]);
      expect(withKeyResponses[0].body.data.MaPhieuDat).toBe(withKeyResponses[1].body.data.MaPhieuDat);
      expect(withKeyResponses[0].body.data.HetHanLuc).toBeTruthy();
      expect(await prisma.phieuDatVe.count({ where: { MaKhachHang: customer1Id } })).toBe(1);
      expect(await prisma.giaoDich.count()).toBe(1);
    });

    it('creates only one CHO_THANH_TOAN booking on concurrent double-click without Idempotency-Key', async () => {
      const { showtimeId, seats } = await seedShowtime(4);
      const [s1, s2] = seats;

      await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id] })
        .expect(200);

      const withoutKeyResponses = await Promise.all([
        request(app)
          .post('/api/v1/dat-ve/thanh-toan')
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id], PhuongThucThanhToan: 'PAYOS' }),
        request(app)
          .post('/api/v1/dat-ve/thanh-toan')
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s2.id, s1.id], PhuongThucThanhToan: 'PAYOS' }),
      ]);

      expect(withoutKeyResponses.map((r) => r.status)).toEqual([200, 200]);
      expect(withoutKeyResponses[0].body.data.MaPhieuDat).toBe(withoutKeyResponses[1].body.data.MaPhieuDat);
      expect(withoutKeyResponses[0].body.data.HetHanLuc).toBeTruthy();
      expect(await prisma.phieuDatVe.count({ where: { MaKhachHang: customer1Id } })).toBe(1);
      expect(await prisma.giaoDich.count()).toBe(1);
    });

    it('returns 409 Conflict when requested seats partially overlap an active CHO_THANH_TOAN booking', async () => {
      const { showtimeId, seats } = await seedShowtime(5);
      const [s1, s2, s3] = seats;

      await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id, s3.id] })
        .expect(200);

      await request(app)
        .post('/api/v1/dat-ve/thanh-toan')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id], PhuongThucThanhToan: 'VNPAY' })
        .expect(200);

      const overlapRes = await request(app)
        .post('/api/v1/dat-ve/thanh-toan')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s2.id, s3.id], PhuongThucThanhToan: 'VNPAY' });

      expect(overlapRes.status).toBe(409);
    });

    it('rejects > MAX_SEATS_PER_BOOKING (422), rejects TIEN_MAT in /thanh-toan (422), and enforces Seat Gap Rule', async () => {
      const { showtimeId, seats } = await seedShowtime(10);

      const tooManyRes = await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          MaSuatChieu: showtimeId,
          DanhSachMaGheSuatChieu: seats.slice(0, MAX_SEATS_PER_BOOKING + 1).map((s) => s.id),
        });
      expect(tooManyRes.status).toBe(422);

      const cashOnlineRes = await request(app)
        .post('/api/v1/dat-ve/thanh-toan')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          MaSuatChieu: showtimeId,
          DanhSachMaGheSuatChieu: [seats[0].id],
          PhuongThucThanhToan: 'TIEN_MAT',
        });
      expect(cashOnlineRes.status).toBe(422);

      const gapEdgeRes = await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [seats[1].id] });
      expect(gapEdgeRes.status).toBe(400);
      expect(gapEdgeRes.body.message).toContain('A1');
    });

    it('huyGiuGhe synchronously cancels linked CHO_THANH_TOAN booking, fails GiaoDich, and frees seats', async () => {
      const { showtimeId, seats } = await seedShowtime(4);
      const [s1, s2] = seats;

      await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id] })
        .expect(200);

      const checkout = await request(app)
        .post('/api/v1/dat-ve/thanh-toan')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id], PhuongThucThanhToan: 'PAYOS' })
        .expect(200);

      const maPhieuDat = checkout.body.data.MaPhieuDat as string;

      await request(app)
        .post('/api/v1/dat-ve/huy-giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s1.id, s2.id] })
        .expect(200);

      const [booking, tx, updatedSeats] = await Promise.all([
        prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: maPhieuDat } }),
        prisma.giaoDich.findFirstOrThrow({ where: { MaPhieuDat: maPhieuDat } }),
        prisma.gheSuatChieu.findMany({ where: { MaGheSuatChieu: { in: [s1.id, s2.id] } } }),
      ]);
      expect(booking.TrangThai).toBe('DA_HUY');
      expect(tx.TrangThai).toBe('THAT_BAI');
      expect(updatedSeats.every((s) => s.TrangThai === 'TRONG' && s.MaTaiKhoanGiu === null)).toBe(true);
    });
  });

  describe('7-9. Expiry job, BookingDomainService contract & refund cutoff', () => {
    it('releaseExpiredSeatHolds expires overdue bookings/holds without touching another active hold', async () => {
      const { seats } = await seedShowtime(4);
      const [expiredSeat, activeSeat] = seats;
      const past = new Date(Date.now() - 30_000);
      const future = new Date(Date.now() + 300_000);

      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: expiredSeat.id },
        data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customer1AccountId, ThoiGianGiuGhe: past },
      });
      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: activeSeat.id },
        data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customer2AccountId, ThoiGianGiuGhe: future },
      });

      const booking = await prisma.phieuDatVe.create({
        data: {
          MaKhachHang: customer1Id,
          TongTien: 80000,
          TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
          HetHanLuc: past,
          ChiTietDatVes: { create: [{ MaGheSuatChieu: expiredSeat.id, GiaVe: 80000 }] },
          GiaoDichs: { create: [{ PhuongThuc: PhuongThucThanhToan.PAYOS, SoTien: 80000, TrangThai: TrangThaiGiaoDich.CHO_XU_LY }] },
        },
      });

      const released = await runReleaseExpiredSeatHolds();
      expect(released).toBe(1);

      const [expBooking, expTx, expSeat, actSeat] = await Promise.all([
        prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: booking.MaPhieuDat } }),
        prisma.giaoDich.findFirstOrThrow({ where: { MaPhieuDat: booking.MaPhieuDat } }),
        prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: expiredSeat.id } }),
        prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: activeSeat.id } }),
      ]);
      expect(expBooking.TrangThai).toBe('HET_HAN');
      expect(expTx.TrangThai).toBe('THAT_BAI');
      expect(expSeat.TrangThai).toBe('TRONG');
      expect(actSeat.TrangThai).toBe('DANG_GIU');
      expect(actSeat.MaTaiKhoanGiu).toBe(customer2AccountId);
    });

    it('confirmBookingFromPayment returns CONFIRMED, ALREADY_CONFIRMED, and LATE_PAYMENT_CONFLICT', async () => {
      const { seats } = await seedShowtime(4);
      const [s1, s2] = seats;
      const now = new Date();
      const future = new Date(now.getTime() + 300_000);

      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: s1.id },
        data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: adminAccountId, ThoiGianGiuGhe: future },
      });
      const counterBooking = await prisma.phieuDatVe.create({
        data: {
          MaKhachHang: null,
          KenhDat: 'TAI_QUAY',
          TongTien: 80000,
          TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
          HetHanLuc: future,
          ChiTietDatVes: { create: [{ MaGheSuatChieu: s1.id, GiaVe: 80000 }] },
        },
      });

      const first = await prisma.$transaction((tx) =>
        bookingDomainService.confirmBookingFromPayment(tx, {
          maPhieuDat: counterBooking.MaPhieuDat,
          maTaiKhoan: null,
          now,
        }),
      );
      expect(first).toEqual({ outcome: 'CONFIRMED', seatIds: [s1.id] });

      const repeat = await prisma.$transaction((tx) =>
        bookingDomainService.confirmBookingFromPayment(tx, {
          maPhieuDat: counterBooking.MaPhieuDat,
          maTaiKhoan: null,
          now,
        }),
      );
      expect(repeat).toEqual({ outcome: 'ALREADY_CONFIRMED' });

      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: s2.id },
        data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customer2AccountId, ThoiGianGiuGhe: future },
      });
      const stolenBooking = await prisma.phieuDatVe.create({
        data: {
          MaKhachHang: customer1Id,
          TongTien: 80000,
          TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
          HetHanLuc: future,
          ChiTietDatVes: { create: [{ MaGheSuatChieu: s2.id, GiaVe: 80000 }] },
        },
      });
      const conflict = await prisma.$transaction((tx) =>
        bookingDomainService.confirmBookingFromPayment(tx, {
          maPhieuDat: stolenBooking.MaPhieuDat,
          maTaiKhoan: null,
          now,
        }),
      );
      expect(conflict).toEqual({ outcome: 'LATE_PAYMENT_CONFLICT', reason: 'SEAT_NO_LONGER_HELD' });
    });

    it('failBookingFromPayment on TAI_QUAY does not release a seat newly held by another CUSTOMER', async () => {
      const { seats } = await seedShowtime(4);
      const [s1] = seats;
      const past = new Date(Date.now() - 10_000);
      const future = new Date(Date.now() + 300_000);

      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: s1.id },
        data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: customer2AccountId, ThoiGianGiuGhe: future },
      });
      const counterBooking = await prisma.phieuDatVe.create({
        data: {
          MaKhachHang: null,
          KenhDat: 'TAI_QUAY',
          TongTien: 80000,
          TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
          HetHanLuc: past,
          ChiTietDatVes: { create: [{ MaGheSuatChieu: s1.id, GiaVe: 80000 }] },
        },
      });

      await prisma.$transaction((tx) =>
        bookingDomainService.failBookingFromPayment(tx, {
          maPhieuDat: counterBooking.MaPhieuDat,
          maTaiKhoan: null,
        }),
      );

      const seat = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: s1.id } });
      expect(seat.TrangThai).toBe('DANG_GIU');
      expect(seat.MaTaiKhoanGiu).toBe(customer2AccountId);
    });

    it('markBookingPendingRefund enforces DaCheckIn=false and >= REFUND_CUTOFF_MINUTES, and supports approve/reject lifecycle', async () => {
      const nearShowtime = await seedShowtime(4, REFUND_CUTOFF_MINUTES - 15);
      const farShowtime = await seedShowtime(4, REFUND_CUTOFF_MINUTES + 60);

      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: nearShowtime.seats[0].id },
        data: { TrangThai: 'DA_DAT' },
      });
      const nearBooking = await prisma.phieuDatVe.create({
        data: {
          MaKhachHang: customer1Id,
          TongTien: 80000,
          TrangThai: TrangThaiPhieuDatVe.DA_THANH_TOAN,
          ChiTietDatVes: { create: [{ MaGheSuatChieu: nearShowtime.seats[0].id, GiaVe: 80000 }] },
        },
      });

      await expect(
        prisma.$transaction((tx) =>
          bookingDomainService.markBookingPendingRefund(tx, {
            maPhieuDat: nearBooking.MaPhieuDat,
            maKhachHang: customer1Id,
            now: new Date(),
          }),
        ),
      ).rejects.toThrow(`${REFUND_CUTOFF_MINUTES}`);

      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: farShowtime.seats[0].id },
        data: { TrangThai: 'DA_DAT' },
      });
      const farBooking = await prisma.phieuDatVe.create({
        data: {
          MaKhachHang: customer1Id,
          TongTien: 80000,
          TrangThai: TrangThaiPhieuDatVe.DA_THANH_TOAN,
          ChiTietDatVes: { create: [{ MaGheSuatChieu: farShowtime.seats[0].id, GiaVe: 80000 }] },
        },
      });

      await prisma.$transaction((tx) =>
        bookingDomainService.markBookingPendingRefund(tx, {
          maPhieuDat: farBooking.MaPhieuDat,
          maKhachHang: customer1Id,
          now: new Date(),
        }),
      );
      await prisma.$transaction((tx) =>
        bookingDomainService.restoreBookingFromRejectedRefund(tx, { maPhieuDat: farBooking.MaPhieuDat }),
      );
      const restored = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: farBooking.MaPhieuDat } });
      expect(restored.TrangThai).toBe('DA_THANH_TOAN');

      await prisma.$transaction((tx) =>
        bookingDomainService.finalizeBookingRefundApproved(tx, {
          maPhieuDat: farBooking.MaPhieuDat,
          allowFromPaid: true,
        }),
      );
      const [cancelled, cancelledSeat] = await Promise.all([
        prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: farBooking.MaPhieuDat } }),
        prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: farShowtime.seats[0].id } }),
      ]);
      expect(cancelled.TrangThai).toBe('DA_HUY');
      expect(cancelledSeat.TrangThai).toBe('TRONG');

      await prisma.gheSuatChieu.update({
        where: { MaGheSuatChieu: farShowtime.seats[1].id },
        data: { TrangThai: 'DA_DAT' },
      });
      const checkedInBooking = await prisma.phieuDatVe.create({
        data: {
          MaKhachHang: customer1Id,
          TongTien: 80000,
          TrangThai: TrangThaiPhieuDatVe.DA_THANH_TOAN,
          DaCheckIn: true,
          ChiTietDatVes: { create: [{ MaGheSuatChieu: farShowtime.seats[1].id, GiaVe: 80000 }] },
        },
      });

      await expect(
        prisma.$transaction((tx) =>
          bookingDomainService.markBookingPendingRefund(tx, {
            maPhieuDat: checkedInBooking.MaPhieuDat,
            maKhachHang: customer1Id,
            now: new Date(),
          }),
        ),
      ).rejects.toThrow('check-in');

      await expect(
        prisma.$transaction((tx) =>
          bookingDomainService.finalizeBookingRefundApproved(tx, {
            maPhieuDat: checkedInBooking.MaPhieuDat,
            allowFromPaid: true,
          }),
        ),
      ).rejects.toThrow('check-in');
    }, 15000);
  });

  describe('10. BAO_TRI (Blocked) seat maintenance & seat map integration', () => {
    it('supports admin BAO_TRI lock/unlock, hides nothing on getSeatMap, and blocks holding BAO_TRI seats', async () => {
      const { showtimeId, seats, roomDisabledGheId } = await seedShowtime(5, 180, true);
      const [s1, s2, s3, s4] = seats;

      await request(app)
        .patch(`/api/v1/admin/suat-chieu/${showtimeId}/ghe/bao-tri`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ DanhSachMaGheSuatChieu: [s2.id], BaoTri: true })
        .expect(200);

      const seatMapRes = await request(app).get(`/api/v1/suat-chieu/${showtimeId}/ghe`).expect(200);
      const rendered = seatMapRes.body.data.Ghe as Array<{
        MaGhe: string;
        MaGheSuatChieu: string | null;
        TrangThai: string;
        GiaVeTinhToan: number;
      }>;
      expect(rendered.find((g) => g.MaGheSuatChieu === s2.id)?.TrangThai).toBe('BAO_TRI');
      expect(rendered.find((g) => g.MaGhe === roomDisabledGheId)).toMatchObject({
        MaGheSuatChieu: null,
        TrangThai: 'BAO_TRI',
      });
      expect(rendered.find((g) => g.MaGheSuatChieu === s1.id)?.GiaVeTinhToan).toBe(80000);

      await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s2.id] })
        .expect(400);

      await request(app)
        .post('/api/v1/dat-ve/giu-ghe')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [s3.id, s4.id] })
        .expect(200);

      await request(app)
        .patch(`/api/v1/admin/suat-chieu/${showtimeId}/ghe/bao-tri`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ DanhSachMaGheSuatChieu: [s3.id], BaoTri: true })
        .expect(400);

      await request(app)
        .patch(`/api/v1/admin/suat-chieu/${showtimeId}/ghe/bao-tri`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ DanhSachMaGheSuatChieu: [s2.id], BaoTri: false })
        .expect(200);
    });
  });
});
