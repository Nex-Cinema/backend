import request from 'supertest';
import { PhuongThucThanhToan, TrangThaiGheSuatChieu, TrangThaiGiaoDich, TrangThaiPhieuDatVe } from '@prisma/client';
import app from '../../src/app';
import prisma from '../../src/config/prisma';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';
import { env } from '../../src/config/env';
import { payOS } from '../../src/utils/payos.util';
import { formatVNPayDateGmt7, verifyVNPaySignature } from '../../src/utils/vnpay.util';
import {
  cleanupTestData,
  createTestAdmin,
  createTestCustomer,
  loginAndGetToken,
} from '../helpers';

describe('PR P1 idempotent payment links (real MySQL)', () => {
  let adminAccountId: string;
  let adminToken: string;
  let customerAccountId: string;
  let customerId: string;
  let customerToken: string;
  let showtimeId: string;
  let seatCounter = 0;

  let payosCreateSpy: jest.SpyInstance;
  let payosCancelSpy: jest.SpyInstance;

  const originalEnvValues = {
    PAYOS_CLIENT_ID: env.PAYOS_CLIENT_ID,
    PAYOS_API_KEY: env.PAYOS_API_KEY,
    PAYOS_CHECKSUM_KEY: env.PAYOS_CHECKSUM_KEY,
    PAYOS_RETURN_URL: env.PAYOS_RETURN_URL,
    PAYOS_CANCEL_URL: env.PAYOS_CANCEL_URL,
    VNPAY_TMN_CODE: env.VNPAY_TMN_CODE,
    VNPAY_HASH_SECRET: env.VNPAY_HASH_SECRET,
    VNPAY_PAYMENT_URL: env.VNPAY_PAYMENT_URL,
    VNPAY_CALLBACK_URL: env.VNPAY_CALLBACK_URL,
  };

  let roomId: string;
  let seatTypeId: string;

  const createShowtimeSeat = async (
    holderAccountId: string | null,
    status: TrangThaiGheSuatChieu,
    holdExpiresAt: Date | null,
  ) => {
    seatCounter += 1;
    const seat = await prisma.ghe.create({
      data: {
        ViTriDay: 'A',
        ViTriCot: seatCounter,
        MaPhong: roomId,
        MaLoaiGhe: seatTypeId,
      },
    });
    return prisma.gheSuatChieu.create({
      data: {
        MaSuatChieu: showtimeId,
        MaGhe: seat.MaGhe,
        TrangThai: status,
        GiaVe: 75000,
        MaTaiKhoanGiu: holderAccountId,
        ThoiGianGiuGhe: holdExpiresAt,
      },
    });
  };

  const createPendingCustomerBooking = async (
    initialProvider: PhuongThucThanhToan,
    options?: {
      holdExpiresAt?: Date;
      bookingExpiresAt?: Date | null;
      createPlaceholderTransaction?: boolean;
    },
  ) => {
    const holdExpiresAt = options?.holdExpiresAt ?? new Date(Date.now() + 10 * 60 * 1000);
    const seat = await createShowtimeSeat(
      customerAccountId,
      TrangThaiGheSuatChieu.DANG_GIU,
      holdExpiresAt,
    );

    const booking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: customerId,
        TongTien: 75000,
        TrangThai: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
        HetHanLuc: options?.bookingExpiresAt ?? null,
        KhaDung: true,
      },
    });

    await prisma.chiTietDatVe.create({
      data: {
        MaPhieuDat: booking.MaPhieuDat,
        MaGheSuatChieu: seat.MaGheSuatChieu,
        GiaVe: 75000,
        KhaDung: true,
      },
    });

    if (options?.createPlaceholderTransaction !== false) {
      await prisma.giaoDich.create({
        data: {
          MaPhieuDat: booking.MaPhieuDat,
          PhuongThuc: initialProvider,
          SoTien: 75000,
          TrangThai: TrangThaiGiaoDich.CHO_XU_LY,
          KhaDung: true,
        },
      });
    }

    return { booking, seat, holdExpiresAt };
  };

  const mockPayosCreateResponse = (params: { orderCode: number; amount: number; expiredAt?: number }) => ({
    bin: '970422',
    accountNumber: '1234567890',
    accountName: 'NEX CINEMA',
    amount: params.amount,
    description: 'DAT VE PHIM',
    orderCode: params.orderCode,
    currency: 'VND',
    paymentLinkId: `plink_${params.orderCode}`,
    status: 'PENDING' as const,
    checkoutUrl: `https://pay.payos.vn/web/${params.orderCode}`,
    qrCode: `000201010212_${params.orderCode}`,
    expiredAt: params.expiredAt,
  });

  beforeAll(async () => {
    const mutableEnv = env as unknown as Record<string, unknown>;
    mutableEnv.PAYOS_CLIENT_ID = 'test-payos-client-id';
    mutableEnv.PAYOS_API_KEY = 'test-payos-api-key';
    mutableEnv.PAYOS_CHECKSUM_KEY = 'test-payos-checksum-key';
    mutableEnv.PAYOS_RETURN_URL = 'https://nexcinema.local/return';
    mutableEnv.PAYOS_CANCEL_URL = 'https://nexcinema.local/cancel';
    mutableEnv.VNPAY_TMN_CODE = 'TESTTMN1';
    mutableEnv.VNPAY_HASH_SECRET = 'test-vnpay-hash-secret-value-for-hmac-sha512';
    mutableEnv.VNPAY_PAYMENT_URL = 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
    mutableEnv.VNPAY_CALLBACK_URL = 'https://nexcinema.local/api/v1/payment/vnpay/return';

    await cleanupTestData();

    await prisma.cauHinhCongThanhToan.createMany({
      data: [
        { NhaCungCap: 'PAYOS', KichHoat: true },
        { NhaCungCap: 'VNPAY', KichHoat: true },
      ],
      skipDuplicates: true,
    });
    await prisma.cauHinhCongThanhToan.updateMany({
      where: { NhaCungCap: { in: ['PAYOS', 'VNPAY'] } },
      data: { KichHoat: true },
    });

    const admin = await createTestAdmin('pay_links_admin');
    const customerAcc = await createTestCustomer('pay_links_customer');
    adminAccountId = admin.MaTaiKhoan;
    customerAccountId = customerAcc.MaTaiKhoan;
    const customerRecord = await prisma.khachHang.findUniqueOrThrow({
      where: { MaTaiKhoan: customerAccountId },
    });
    customerId = customerRecord.MaKhachHang;

    adminToken = await loginAndGetToken(app, 'pay_links_admin');
    customerToken = await loginAndGetToken(app, 'pay_links_customer');

    const movie = await prisma.phim.create({
      data: {
        TenPhim: 'Payment Links Test Movie',
        TheLoai: 'Sci-Fi',
        ThoiLuong: 120,
        NgayKhoiChieu: new Date('2026-06-01'),
        GioiHanTuoi: 'P',
        Trailer: 'https://example.com/trailer',
      },
    });
    const roomType = await prisma.loaiPhong.create({ data: { TenLoaiPhong: 'Standard PL', PhuThu: 0 } });
    const seatMap = await prisma.soDoGhe.create({ data: { TenSoDo: 'PL 10x10', SoHang: 10, SoCot: 10 } });
    const room = await prisma.phongChieu.create({
      data: { TenPhong: 'Room PL 01', MaLoaiPhong: roomType.MaLoaiPhong, MaSoDo: seatMap.MaSoDo },
    });
    const dayType = await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Weekday PL', PhuThu: 0 } });
    const seatType = await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Normal PL', PhuThu: 0 } });
    const showtimeStart = toCinemaWallClockDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
    const showtime = await prisma.suatChieu.create({
      data: {
        MaPhim: movie.MaPhim,
        MaPhong: room.MaPhong,
        MaLoaiNgay: dayType.MaLoaiNgay,
        NgayChieu: showtimeStart,
        GioChieu: showtimeStart,
        GiaVeGoc: 75000,
      },
    });

    roomId = room.MaPhong;
    seatTypeId = seatType.MaLoaiGhe;
    showtimeId = showtime.MaSuatChieu;
  });

  beforeEach(() => {
    payosCreateSpy = jest
      .spyOn(payOS.paymentRequests, 'create')
      .mockImplementation(async (params: any) => mockPayosCreateResponse(params));
    payosCancelSpy = jest
      .spyOn(payOS.paymentRequests, 'cancel')
      .mockResolvedValue({} as any);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    const mutableEnv = env as unknown as Record<string, unknown>;
    Object.assign(mutableEnv, originalEnvValues);
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it('rejects invalid UUID MaPhieuDat with HTTP 422 on PayOS and VNPay create endpoints', async () => {
    const payosRes = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: 'not-a-valid-uuid' });

    const vnpayRes = await request(app)
      .post('/api/v1/payment/vnpay/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: '12345' });

    expect(payosRes.status).toBe(422);
    expect(vnpayRes.status).toBe(422);
    expect(payosCreateSpy).not.toHaveBeenCalled();
  });

  it('returns identical PayOS link when called twice while active and passes expiredAt', async () => {
    const { booking, holdExpiresAt } = await createPendingCustomerBooking('PAYOS');

    const first = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });

    const second = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.data.orderCode).toBe(first.body.data.orderCode);
    expect(second.body.data.checkoutUrl).toBe(first.body.data.checkoutUrl);
    expect(second.body.data.qrCode).toBe(first.body.data.qrCode);
    expect(second.body.data.maGiaoDich).toBe(first.body.data.maGiaoDich);
    expect(payosCreateSpy).toHaveBeenCalledTimes(1);

    const passedExpiredAt = payosCreateSpy.mock.calls[0][0].expiredAt;
    expect(typeof passedExpiredAt).toBe('number');
    expect(passedExpiredAt).toBe(Math.floor(holdExpiresAt.getTime() / 1000));
  });

  it('reuses active counter PayOS link on recreateCounterPayosLink', async () => {
    const seat = await createShowtimeSeat(null, TrangThaiGheSuatChieu.TRONG, null);

    const saleRes = await request(app)
      .post('/api/v1/admin/ban-ve-tai-quay')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        MaSuatChieu: showtimeId,
        DanhSachMaGheSuatChieu: [seat.MaGheSuatChieu],
        PhuongThucThanhToan: 'PAYOS',
      });

    expect(saleRes.status).toBe(200);
    const maPhieuDat = saleRes.body.data.MaPhieuDat as string;
    const firstPayment = saleRes.body.data.payment;

    const recreateRes = await request(app)
      .post(`/api/v1/admin/ban-ve-tai-quay/${maPhieuDat}/payos`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(recreateRes.status).toBe(200);
    expect(recreateRes.body.data.orderCode).toBe(firstPayment.orderCode);
    expect(recreateRes.body.data.checkoutUrl).toBe(firstPayment.checkoutUrl);
    expect(recreateRes.body.data.maGiaoDich).toBe(firstPayment.maGiaoDich);
    expect(payosCreateSpy).toHaveBeenCalledTimes(1);

    const counterTx = await prisma.giaoDich.findUnique({
      where: { MaGiaoDich: firstPayment.maGiaoDich },
    });
    expect(counterTx?.PaymentUrl).toBe(firstPayment.checkoutUrl);
    expect(adminAccountId).toBeTruthy();
  });

  it('returns identical signed VNPay URL with GMT+7 vnp_ExpireDate when called twice', async () => {
    const { booking, holdExpiresAt } = await createPendingCustomerBooking('VNPAY');

    const first = await request(app)
      .post('/api/v1/payment/vnpay/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });

    const second = await request(app)
      .post('/api/v1/payment/vnpay/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.data.paymentUrl).toBe(first.body.data.paymentUrl);
    expect(second.body.data.vnpTxnRef).toBe(first.body.data.vnpTxnRef);
    expect(second.body.data.maGiaoDich).toBe(first.body.data.maGiaoDich);

    const parsedUrl = new URL(first.body.data.paymentUrl);
    const queryParams = Object.fromEntries(parsedUrl.searchParams.entries());
    expect(verifyVNPaySignature(queryParams, env.VNPAY_HASH_SECRET)).toBe(true);
    expect(queryParams.vnp_ExpireDate).toBe(formatVNPayDateGmt7(holdExpiresAt));
    expect(queryParams.vnp_TxnRef).toBe(first.body.data.vnpTxnRef);
  });

  it('switches providers PAYOS -> VNPAY -> PAYOS cleanly, preserving old references and surviving cancel failure', async () => {
    payosCancelSpy.mockRejectedValueOnce(new Error('PayOS cancel timeout'));
    const { booking } = await createPendingCustomerBooking('PAYOS');

    // Step 1: initial PayOS link
    const payos1 = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });
    expect(payos1.status).toBe(200);
    const oldOrderCode = payos1.body.data.orderCode as number;
    const oldPayosTxId = payos1.body.data.maGiaoDich as string;

    // Step 2: switch PAYOS -> VNPAY (cancel throws, must still return 200)
    const vnpay1 = await request(app)
      .post('/api/v1/payment/vnpay/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });
    expect(vnpay1.status).toBe(200);
    expect(payosCancelSpy).toHaveBeenCalledWith(oldOrderCode);

    const oldPayosTx = await prisma.giaoDich.findUniqueOrThrow({
      where: { MaGiaoDich: oldPayosTxId },
    });
    expect(oldPayosTx.TrangThai).toBe('THAT_BAI');
    expect(oldPayosTx.MaGiaoDichNgoai).toBe(String(oldOrderCode));

    const vnpayTxId = vnpay1.body.data.maGiaoDich as string;
    const vnpayTxnRef = vnpay1.body.data.vnpTxnRef as string;
    const activeVnpayTx = await prisma.giaoDich.findUniqueOrThrow({
      where: { MaGiaoDich: vnpayTxId },
    });
    expect(activeVnpayTx.TrangThai).toBe('CHO_XU_LY');
    expect(activeVnpayTx.PaymentUrl).toBe(vnpay1.body.data.paymentUrl);

    // Step 3: switch VNPAY -> PAYOS
    const payos2 = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });
    expect(payos2.status).toBe(200);
    expect(payos2.body.data.maGiaoDich).not.toBe(oldPayosTxId);
    expect(payos2.body.data.orderCode).not.toBe(oldOrderCode);

    const oldVnpayTx = await prisma.giaoDich.findUniqueOrThrow({
      where: { MaGiaoDich: vnpayTxId },
    });
    expect(oldVnpayTx.TrangThai).toBe('THAT_BAI');
    expect(oldVnpayTx.MaGiaoDichNgoai).toBe(vnpayTxnRef);

    const activePayosTx = await prisma.giaoDich.findUniqueOrThrow({
      where: { MaGiaoDich: payos2.body.data.maGiaoDich },
    });
    expect(activePayosTx.TrangThai).toBe('CHO_XU_LY');
    expect(activePayosTx.PhuongThuc).toBe('PAYOS');
  });

  it('returns 200 and 409 on concurrent PayOS double-click with only one gateway call', async () => {
    const { booking } = await createPendingCustomerBooking('PAYOS');

    payosCreateSpy.mockImplementationOnce(async (params: any) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return mockPayosCreateResponse(params);
    });

    const [res1, res2] = await Promise.all([
      request(app)
        .post('/api/v1/payment/payos/create')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ MaPhieuDat: booking.MaPhieuDat }),
      request(app)
        .post('/api/v1/payment/payos/create')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ MaPhieuDat: booking.MaPhieuDat }),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    expect(payosCreateSpy).toHaveBeenCalledTimes(1);
  });

  it('marks attempt 1 THAT_BAI on PayOS API failure and succeeds with a new transaction on retry', async () => {
    const { booking } = await createPendingCustomerBooking('PAYOS');

    payosCreateSpy.mockRejectedValueOnce(new Error('PayOS upstream 503'));

    const failedRes = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });

    expect(failedRes.status).toBeGreaterThanOrEqual(500);

    const attempt1Rows = await prisma.giaoDich.findMany({
      where: { MaPhieuDat: booking.MaPhieuDat },
    });
    expect(attempt1Rows).toHaveLength(1);
    expect(attempt1Rows[0].TrangThai).toBe('THAT_BAI');
    expect(attempt1Rows[0].MaGiaoDichNgoai).toBeTruthy();

    const retryRes = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: booking.MaPhieuDat });

    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.maGiaoDich).not.toBe(attempt1Rows[0].MaGiaoDich);
    expect(String(retryRes.body.data.orderCode)).not.toBe(attempt1Rows[0].MaGiaoDichNgoai);

    const reloadedAttempt1 = await prisma.giaoDich.findUniqueOrThrow({
      where: { MaGiaoDich: attempt1Rows[0].MaGiaoDich },
    });
    expect(reloadedAttempt1.MaGiaoDichNgoai).toBe(attempt1Rows[0].MaGiaoDichNgoai);
    expect(reloadedAttempt1.TrangThai).toBe('THAT_BAI');
  });

  it('rejects link creation with HTTP 400 when less than 30 seconds of seat hold remain', async () => {
    const shortExpiry = new Date(Date.now() + 15 * 1000);
    const { booking: payosBooking } = await createPendingCustomerBooking('PAYOS', {
      holdExpiresAt: shortExpiry,
    });
    const { booking: vnpayBooking } = await createPendingCustomerBooking('VNPAY', {
      holdExpiresAt: shortExpiry,
    });

    const payosRes = await request(app)
      .post('/api/v1/payment/payos/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: payosBooking.MaPhieuDat });

    const vnpayRes = await request(app)
      .post('/api/v1/payment/vnpay/create')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ MaPhieuDat: vnpayBooking.MaPhieuDat });

    expect(payosRes.status).toBe(400);
    expect(vnpayRes.status).toBe(400);
    expect(payosCreateSpy).not.toHaveBeenCalled();
  });
});
