import request from 'supertest';
import app from '../../src/app';
import prisma from '../../src/config/prisma';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';
import { runReleaseExpiredSeatHolds } from '../../src/jobs/releaseExpiredSeatHolds.job';
import { payOS } from '../../src/utils/payos.util';
import { cleanupTestData, createTestAdmin, createTestCustomer, loginAndGetToken } from '../helpers';

describe('Admin counter sale', () => {
  let adminToken: string;
  let customerToken: string;
  let customerAccountId: string;
  let showtimeId: string;
  let seatId: string;
  let payosSeatId: string;
  let expiredHoldSeatId: string;
  let maintenanceSeatId: string;

  beforeAll(async () => {
    await cleanupTestData();
    await prisma.cauHinhVanHanh.upsert({
      where: { Id: 1 },
      update: { ThoiGianGiuGhePhut: 10 },
      create: { Id: 1, ThoiGianGiuGhePhut: 10 },
    });
    await prisma.cauHinhCongThanhToan.upsert({
      where: { NhaCungCap: 'PAYOS' },
      update: { KichHoat: true },
      create: { NhaCungCap: 'PAYOS', KichHoat: true },
    });
    await createTestAdmin('counter_admin');
    const customer = await createTestCustomer('counter_customer');
    customerAccountId = customer.MaTaiKhoan;
    adminToken = await loginAndGetToken(app, 'counter_admin');
    customerToken = await loginAndGetToken(app, 'counter_customer');

    const movie = await prisma.phim.create({
      data: { TenPhim: 'Counter Sale Movie', TheLoai: 'Drama', ThoiLuong: 100, NgayKhoiChieu: new Date(), GioiHanTuoi: 'P', Trailer: 'https://example.com/trailer' },
    });
    const roomType = await prisma.loaiPhong.create({ data: { TenLoaiPhong: 'Counter Room', PhuThu: 10000 } });
    const seatMap = await prisma.soDoGhe.create({ data: { TenSoDo: 'Counter 1x4', SoHang: 1, SoCot: 4 } });
    const room = await prisma.phongChieu.create({ data: { TenPhong: 'Counter 01', MaLoaiPhong: roomType.MaLoaiPhong, MaSoDo: seatMap.MaSoDo } });
    const dayType = await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Counter Day', PhuThu: 5000 } });
    const seatType = await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Counter Seat', PhuThu: 5000 } });
    const showtimeStart = toCinemaWallClockDate(new Date(Date.now() + 60 * 60 * 1000));
    const showtime = await prisma.suatChieu.create({
      data: { MaPhim: movie.MaPhim, MaPhong: room.MaPhong, MaLoaiNgay: dayType.MaLoaiNgay, NgayChieu: showtimeStart, GioChieu: showtimeStart, GiaVeGoc: 50000 },
    });
    const [seat1, seat2, seat3, seat4] = await Promise.all(
      [1, 2, 3, 4].map((col) =>
        prisma.ghe.create({ data: { ViTriDay: 'A', ViTriCot: col, MaPhong: room.MaPhong, MaLoaiGhe: seatType.MaLoaiGhe } }),
      ),
    );
    const [gsc1, gsc2, gsc3, gsc4] = await Promise.all([
      prisma.gheSuatChieu.create({ data: { MaSuatChieu: showtime.MaSuatChieu, MaGhe: seat1.MaGhe, TrangThai: 'TRONG', GiaVe: 70000 } }),
      prisma.gheSuatChieu.create({ data: { MaSuatChieu: showtime.MaSuatChieu, MaGhe: seat2.MaGhe, TrangThai: 'TRONG', GiaVe: 70000 } }),
      prisma.gheSuatChieu.create({
        data: {
          MaSuatChieu: showtime.MaSuatChieu,
          MaGhe: seat3.MaGhe,
          TrangThai: 'DANG_GIU',
          MaTaiKhoanGiu: customerAccountId,
          ThoiGianGiuGhe: new Date(Date.now() - 30 * 1000),
          GiaVe: 70000,
        },
      }),
      prisma.gheSuatChieu.create({ data: { MaSuatChieu: showtime.MaSuatChieu, MaGhe: seat4.MaGhe, TrangThai: 'BAO_TRI', GiaVe: 70000 } }),
    ]);
    showtimeId = showtime.MaSuatChieu;
    seatId = gsc1.MaGheSuatChieu;
    payosSeatId = gsc2.MaGheSuatChieu;
    expiredHoldSeatId = gsc3.MaGheSuatChieu;
    maintenanceSeatId = gsc4.MaGheSuatChieu;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it('creates a paid guest booking for an Admin cash sale', async () => {
    const response = await request(app)
      .post('/api/v1/admin/ban-ve-tai-quay')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        MaSuatChieu: showtimeId,
        DanhSachMaGheSuatChieu: [seatId],
        PhuongThucThanhToan: 'TIEN_MAT',
        TenKhachHang: 'Khach vang lai',
        SoDienThoai: '0900000000',
      });

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      TongTien: 70000,
      TrangThai: 'DA_THANH_TOAN',
      PhuongThucThanhToan: 'TIEN_MAT',
    });
    expect(response.body.data.QRPayload).toBe(`QR_${response.body.data.MaPhieuDat}`);

    const receiptUrl = `/api/v1/admin/ban-ve-tai-quay/${response.body.data.MaPhieuDat}/bien-nhan`;
    const print = await request(app).get(receiptUrl).query({ format: 'print' })
      .set('Authorization', `Bearer ${adminToken}`).expect(200);
    expect(print.body.data).toMatchObject({
      method: 'Tiền mặt', amount: 70000, qr: response.body.data.QRPayload, channel: 'TAI_QUAY',
    });
    expect(JSON.stringify(print.body.data)).not.toContain('0900000000');
    expect(print.headers['cache-control']).toContain('no-store');
    await request(app).get(receiptUrl).set('Authorization', `Bearer ${adminToken}`)
      .expect(200).expect('Content-Type', /application\/pdf/);
    await request(app).get(receiptUrl).set('Authorization', `Bearer ${customerToken}`).expect(403);
    expect(await prisma.thuBienNhan.count()).toBe(0);

    const bookings = await prisma.$queryRaw<Array<{ MaKhachHang: string | null; KenhDat: string; TenKhachHangTaiQuay: string }>>`
      SELECT MaKhachHang, KenhDat, TenKhachHangTaiQuay
      FROM phieu_dat_ve
      WHERE MaPhieuDat = ${response.body.data.MaPhieuDat}
    `;
    expect(bookings[0]).toMatchObject({ MaKhachHang: null, KenhDat: 'TAI_QUAY', TenKhachHangTaiQuay: 'Khach vang lai' });

    const searchResponse = await request(app)
      .get('/api/v1/admin/giao-dich/phieu-dat?search=Khach%20vang%20lai')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(searchResponse.status).toBe(200);
    expect(searchResponse.body.pagination.total).toBe(1);
  });

  it('allows only Admin accounts to create a counter sale', async () => {
    const response = await request(app)
      .post('/api/v1/admin/ban-ve-tai-quay')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [seatId], PhuongThucThanhToan: 'TIEN_MAT' });

    expect(response.status).toBe(403);
  });

  it('does not sell the same seat twice', async () => {
    const response = await request(app)
      .post('/api/v1/admin/ban-ve-tai-quay')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ MaSuatChieu: showtimeId, DanhSachMaGheSuatChieu: [seatId], PhuongThucThanhToan: 'TIEN_MAT' });

    expect(response.status).toBe(400);
  });

  it('claims an expired customer hold cleanly and rejects BAO_TRI seats', async () => {
    const expiredRes = await request(app)
      .post('/api/v1/admin/ban-ve-tai-quay')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        MaSuatChieu: showtimeId,
        DanhSachMaGheSuatChieu: [expiredHoldSeatId],
        PhuongThucThanhToan: 'TIEN_MAT',
      });
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.body.data.TrangThai).toBe('DA_THANH_TOAN');

    const maintRes = await request(app)
      .post('/api/v1/admin/ban-ve-tai-quay')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        MaSuatChieu: showtimeId,
        DanhSachMaGheSuatChieu: [maintenanceSeatId],
        PhuongThucThanhToan: 'TIEN_MAT',
      });
    expect(maintRes.status).toBe(400);
  });

  it('creates CHO_THANH_TOAN booking with HetHanLuc for PAYOS counter sale and expires it via job', async () => {
    const payosCreateSpy = jest
      .spyOn(payOS.paymentRequests, 'create')
      .mockImplementationOnce(async (payload) => ({
        bin: '970422',
        accountNumber: '0000000000',
        accountName: 'NEX CINEMA',
        amount: payload.amount,
        description: payload.description,
        orderCode: payload.orderCode,
        currency: 'VND',
        paymentLinkId: 'mock-counter-payos-link',
        status: 'PENDING',
        expiredAt: Math.floor(Date.now() / 1000) + 600,
        checkoutUrl: 'https://pay.payos.vn/web/mock-counter-payos',
        qrCode: '000201mockqr',
      }));

    const res = await request(app)
      .post('/api/v1/admin/ban-ve-tai-quay')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        MaSuatChieu: showtimeId,
        DanhSachMaGheSuatChieu: [payosSeatId],
        PhuongThucThanhToan: 'PAYOS',
      });

    expect(payosCreateSpy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.body.data.TrangThai).toBe('CHO_THANH_TOAN');
    expect(res.body.data.QRPayload).toBeNull();
    expect(res.body.data.ThoiGianHetHan).toBeTruthy();
    expect(res.body.data.payment?.checkoutUrl).toBe('https://pay.payos.vn/web/mock-counter-payos');

    const maPhieuDat = res.body.data.MaPhieuDat as string;
    await request(app).get(`/api/v1/admin/ban-ve-tai-quay/${maPhieuDat}/bien-nhan`)
      .set('Authorization', `Bearer ${adminToken}`).expect(404);
    const past = new Date(Date.now() - 5000);
    await prisma.phieuDatVe.update({ where: { MaPhieuDat: maPhieuDat }, data: { HetHanLuc: past } });
    await prisma.gheSuatChieu.update({ where: { MaGheSuatChieu: payosSeatId }, data: { ThoiGianGiuGhe: past } });

    const released = await runReleaseExpiredSeatHolds();
    expect(released).toBeGreaterThanOrEqual(1);

    const [booking, tx, seat] = await Promise.all([
      prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: maPhieuDat } }),
      prisma.giaoDich.findFirstOrThrow({ where: { MaPhieuDat: maPhieuDat } }),
      prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: payosSeatId } }),
    ]);
    expect(booking.TrangThai).toBe('HET_HAN');
    expect(tx.TrangThai).toBe('THAT_BAI');
    expect(seat.TrangThai).toBe('TRONG');
  });
});
