import crypto from 'crypto';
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
import { env } from '../../src/config/env';
import { payOS } from '../../src/utils/payos.util';
import { generateVNPaySecureHash } from '../../src/utils/vnpay.util';
import {
  cleanupTestData,
  createTestAdmin,
  createTestCustomer,
  loginAndGetToken,
} from '../helpers';

describe('PR P2 unified payment confirmation & late payment handling (real MySQL)', () => {
  let adminAccountId: string;
  let customerAAccountId: string;
  let customerAId: string;
  let customerAToken: string;
  let customerBAccountId: string;
  let showtimeId: string;
  let roomId: string;
  let seatTypeId: string;
  let seatCounter = 0;
  let orderCodeCounter = 800000000000;

  let payosVerifySpy: jest.SpyInstance;
  let payosGetSpy: jest.SpyInstance;

  const originalEnvValues = {
    SMTP_HOST: env.SMTP_HOST,
    SMTP_USER: env.SMTP_USER,
    SMTP_PASS: env.SMTP_PASS,
    SMTP_FROM: env.SMTP_FROM,
    BOOKING_CALENDAR_EMAIL_ENABLED: env.BOOKING_CALENDAR_EMAIL_ENABLED,
    BOOKING_RECEIPT_EMAIL_ENABLED: env.BOOKING_RECEIPT_EMAIL_ENABLED,
    PAYOS_CLIENT_ID: env.PAYOS_CLIENT_ID,
    PAYOS_API_KEY: env.PAYOS_API_KEY,
    PAYOS_CHECKSUM_KEY: env.PAYOS_CHECKSUM_KEY,
    VNPAY_TMN_CODE: env.VNPAY_TMN_CODE,
    VNPAY_HASH_SECRET: env.VNPAY_HASH_SECRET,
  };

  const nextOrderCode = () => {
    orderCodeCounter += 1;
    return orderCodeCounter;
  };

  const createShowtimeSeat = async (
    holderAccountId: string | null,
    status: TrangThaiGheSuatChieu,
    holdExpiresAt: Date | null,
  ) => {
    seatCounter += 1;
    const seat = await prisma.ghe.create({
      data: {
        ViTriDay: 'B',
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
        GiaVe: 80000,
        MaTaiKhoanGiu: holderAccountId,
        ThoiGianGiuGhe: holdExpiresAt,
      },
    });
  };

  const createFixture = async (params: {
    provider: PhuongThucThanhToan;
    channel?: 'TRUC_TUYEN' | 'TAI_QUAY';
    bookingStatus?: TrangThaiPhieuDatVe;
    txStatus?: TrangThaiGiaoDich;
    seatStatus?: TrangThaiGheSuatChieu;
    seatHolderId?: string | null;
    seatHoldExpiresAt?: Date | null;
    externalRef?: string;
    amount?: number;
  }) => {
    const channel = params.channel ?? 'TRUC_TUYEN';
    const amount = params.amount ?? 80000;
    const defaultHolder = channel === 'TAI_QUAY' ? adminAccountId : customerAAccountId;
    const seat = await createShowtimeSeat(
      params.seatHolderId !== undefined ? params.seatHolderId : defaultHolder,
      params.seatStatus ?? TrangThaiGheSuatChieu.DANG_GIU,
      params.seatHoldExpiresAt !== undefined
        ? params.seatHoldExpiresAt
        : new Date(Date.now() + 10 * 60 * 1000),
    );

    const booking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: channel === 'TAI_QUAY' ? null : customerAId,
        KenhDat: channel,
        TongTien: amount,
        TrangThai: params.bookingStatus ?? TrangThaiPhieuDatVe.CHO_THANH_TOAN,
        KhaDung: true,
      },
    });

    await prisma.chiTietDatVe.create({
      data: {
        MaPhieuDat: booking.MaPhieuDat,
        MaGheSuatChieu: seat.MaGheSuatChieu,
        GiaVe: amount,
        KhaDung: true,
      },
    });

    const txId = crypto.randomUUID();
    const externalRef =
      params.externalRef ??
      (params.provider === 'PAYOS' ? String(nextOrderCode()) : txId);

    const transaction = await prisma.giaoDich.create({
      data: {
        MaGiaoDich: txId,
        MaPhieuDat: booking.MaPhieuDat,
        PhuongThuc: params.provider,
        SoTien: amount,
        TrangThai: params.txStatus ?? TrangThaiGiaoDich.CHO_XU_LY,
        MaGiaoDichNgoai: externalRef,
        KhaDung: true,
      },
    });

    return { booking, seat, transaction, externalRef };
  };

  const buildSignedVnpayIpnQuery = (overrides: Record<string, string>) => {
    const params: Record<string, string> = {
      vnp_TmnCode: env.VNPAY_TMN_CODE,
      vnp_Amount: '8000000',
      vnp_ResponseCode: '00',
      vnp_TransactionStatus: '00',
      vnp_TxnRef: crypto.randomUUID(),
      ...overrides,
    };
    params.vnp_SecureHash = generateVNPaySecureHash(params, env.VNPAY_HASH_SECRET);
    return params;
  };

  beforeAll(async () => {
    const mutableEnv = env as unknown as Record<string, unknown>;
    // Only server.ts starts the mail worker. No network delivery in this suite.
    mutableEnv.SMTP_HOST = 'smtp.example.test';
    mutableEnv.SMTP_USER = 'cinema@example.test';
    mutableEnv.SMTP_PASS = 'test';
    mutableEnv.SMTP_FROM = 'NexCinema <cinema@example.test>';
    mutableEnv.BOOKING_CALENDAR_EMAIL_ENABLED = true;
    mutableEnv.BOOKING_RECEIPT_EMAIL_ENABLED = true;
    mutableEnv.PAYOS_CLIENT_ID = 'test-payos-client-id';
    mutableEnv.PAYOS_API_KEY = 'test-payos-api-key';
    mutableEnv.PAYOS_CHECKSUM_KEY = 'test-payos-checksum-key';
    mutableEnv.VNPAY_TMN_CODE = 'TESTTMN2';
    mutableEnv.VNPAY_HASH_SECRET = 'test-vnpay-hash-secret-pr2-confirmation';

    await cleanupTestData();

    const admin = await createTestAdmin('pay_confirm_admin');
    const customerA = await createTestCustomer('pay_confirm_cust_a');
    const customerB = await createTestCustomer('pay_confirm_cust_b');
    adminAccountId = admin.MaTaiKhoan;
    customerAAccountId = customerA.MaTaiKhoan;
    customerBAccountId = customerB.MaTaiKhoan;

    const customerARec = await prisma.khachHang.findUniqueOrThrow({
      where: { MaTaiKhoan: customerAAccountId },
    });
    customerAId = customerARec.MaKhachHang;
    customerAToken = await loginAndGetToken(app, 'pay_confirm_cust_a');

    const movie = await prisma.phim.create({
      data: {
        TenPhim: 'Payment Confirmation Test Movie',
        TheLoai: 'Action',
        ThoiLuong: 110,
        NgayKhoiChieu: new Date('2026-06-01'),
        GioiHanTuoi: 'P',
        Trailer: 'https://example.com/trailer',
      },
    });
    const roomType = await prisma.loaiPhong.create({ data: { TenLoaiPhong: 'Standard PC', PhuThu: 0 } });
    const seatMap = await prisma.soDoGhe.create({ data: { TenSoDo: 'PC 20x10', SoHang: 20, SoCot: 10 } });
    const room = await prisma.phongChieu.create({
      data: { TenPhong: 'Room PC 01', MaLoaiPhong: roomType.MaLoaiPhong, MaSoDo: seatMap.MaSoDo },
    });
    const dayType = await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Weekday PC', PhuThu: 0 } });
    const seatType = await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Normal PC', PhuThu: 0 } });
    const showtimeStart = toCinemaWallClockDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
    const showtime = await prisma.suatChieu.create({
      data: {
        MaPhim: movie.MaPhim,
        MaPhong: room.MaPhong,
        MaLoaiNgay: dayType.MaLoaiNgay,
        NgayChieu: showtimeStart,
        GioChieu: showtimeStart,
        GiaVeGoc: 80000,
      },
    });

    roomId = room.MaPhong;
    seatTypeId = seatType.MaLoaiGhe;
    showtimeId = showtime.MaSuatChieu;
  });

  beforeEach(() => {
    payosVerifySpy = jest.spyOn(payOS.webhooks, 'verify');
    payosGetSpy = jest.spyOn(payOS.paymentRequests, 'get');
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    const mutableEnv = env as unknown as Record<string, unknown>;
    Object.assign(mutableEnv, originalEnvValues);
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it('confirms Customer and Counter TAI_QUAY bookings via PayOS webhook', async () => {
    const cust = await createFixture({ provider: 'PAYOS', channel: 'TRUC_TUYEN' });
    const counter = await createFixture({ provider: 'PAYOS', channel: 'TAI_QUAY' });

    payosVerifySpy
      .mockResolvedValueOnce({ orderCode: Number(cust.externalRef), amount: 80000, code: '00', description: 'OK' })
      .mockResolvedValueOnce({ orderCode: Number(counter.externalRef), amount: 80000, code: '00', description: 'OK' });

    const custRes = await request(app)
      .post('/api/v1/payment/payos/webhook')
      .send({ data: { orderCode: Number(cust.externalRef) }, signature: 'sig' });
    const counterRes = await request(app)
      .post('/api/v1/payment/payos/webhook')
      .send({ data: { orderCode: Number(counter.externalRef) }, signature: 'sig' });

    expect(custRes.status).toBe(200);
    expect(counterRes.status).toBe(200);

    expect(await prisma.thuBienNhan.findMany()).toMatchObject([{
      MaPhieuDat: cust.booking.MaPhieuDat, MaGiaoDich: cust.transaction.MaGiaoDich, DaGuiLuc: null,
    }]);
    expect(await prisma.thuMoiLich.findMany()).toMatchObject([{
      MaPhieuDat: cust.booking.MaPhieuDat,
      Email: 'pay_confirm_cust_a@test.com',
      DaMoiLuc: null,
    }]);
    for (const fixture of [cust, counter]) {
      const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
      const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } });
      const st = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: fixture.seat.MaGheSuatChieu } });
      expect(tx.TrangThai).toBe('THANH_CONG');
      expect(bk.TrangThai).toBe('DA_THANH_TOAN');
      expect(st.TrangThai).toBe('DA_DAT');
      expect(st.MaTaiKhoanGiu).toBeNull();
      expect(st.ThoiGianGiuGhe).toBeNull();
    }
  });

  it('rejects PayOS webhook with amount mismatch (HTTP 400) without mutating DB state', async () => {
    const fixture = await createFixture({ provider: 'PAYOS', amount: 80000 });
    payosVerifySpy.mockResolvedValueOnce({
      orderCode: Number(fixture.externalRef),
      amount: 50000,
      code: '00',
      description: 'Underpaid',
    });

    const res = await request(app)
      .post('/api/v1/payment/payos/webhook')
      .send({ data: { orderCode: Number(fixture.externalRef) }, signature: 'sig' });

    expect(res.status).toBe(400);
    expect(await prisma.thuMoiLich.findUnique({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } })).toBeNull();

    const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
    const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } });
    const st = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: fixture.seat.MaGheSuatChieu } });
    expect(tx.TrangThai).toBe('CHO_XU_LY');
    expect(bk.TrangThai).toBe('CHO_THANH_TOAN');
    expect(st.TrangThai).toBe('DANG_GIU');
  });

  it('handles sequential and concurrent duplicate PayOS webhooks idempotently', async () => {
    const fixture = await createFixture({ provider: 'PAYOS' });
    payosVerifySpy.mockResolvedValue({
      orderCode: Number(fixture.externalRef),
      amount: 80000,
      code: '00',
      description: 'Duplicate OK',
    });

    const [r1, r2] = await Promise.all([
      request(app).post('/api/v1/payment/payos/webhook').send({ data: { orderCode: Number(fixture.externalRef) }, signature: 'sig' }),
      request(app).post('/api/v1/payment/payos/webhook').send({ data: { orderCode: Number(fixture.externalRef) }, signature: 'sig' }),
    ]);
    const r3 = await request(app)
      .post('/api/v1/payment/payos/webhook')
      .send({ data: { orderCode: Number(fixture.externalRef) }, signature: 'sig' });

    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    expect(await prisma.thuMoiLich.count({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } })).toBe(1);
    expect(await prisma.thuBienNhan.count({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } })).toBe(1);

    const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
    const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } });
    const refunds = await prisma.lichSuHoanTien.findMany({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
    expect(tx.TrangThai).toBe('THANH_CONG');
    expect(bk.TrangThai).toBe('DA_THANH_TOAN');
    expect(refunds).toHaveLength(0);
  });

  it('verifies amountPaid and handles PAID/CANCELLED during PayOS status poll', async () => {
    const paidFixture = await createFixture({ provider: 'PAYOS' });
    payosGetSpy.mockResolvedValueOnce({ status: 'PAID', amount: 80000, amountPaid: 70000 });

    const mismatchRes = await request(app)
      .get(`/api/v1/payment/payos/${paidFixture.transaction.MaGiaoDich}/status`)
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(mismatchRes.status).toBe(200);
    expect(mismatchRes.body.data.trangThaiGiaoDich).toBe('CHO_XU_LY');

    payosGetSpy.mockResolvedValueOnce({ status: 'PAID', amount: 80000, amountPaid: 80000 });
    const okRes = await request(app)
      .get(`/api/v1/payment/payos/${paidFixture.transaction.MaGiaoDich}/status`)
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.trangThaiGiaoDich).toBe('THANH_CONG');
    expect(okRes.body.data.trangThaiPhieuDatVe).toBe('DA_THANH_TOAN');

    const cancelFixture = await createFixture({ provider: 'PAYOS' });
    payosGetSpy.mockResolvedValueOnce({ status: 'CANCELLED', amount: 80000, amountPaid: 0 });
    const cancelRes = await request(app)
      .get(`/api/v1/payment/payos/${cancelFixture.transaction.MaGiaoDich}/status`)
      .set('Authorization', `Bearer ${customerAToken}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.trangThaiGiaoDich).toBe('THAT_BAI');
    expect(cancelRes.body.data.trangThaiPhieuDatVe).toBe('DA_HUY');

    const releasedSeat = await prisma.gheSuatChieu.findUniqueOrThrow({
      where: { MaGheSuatChieu: cancelFixture.seat.MaGheSuatChieu },
    });
    expect(releasedSeat.TrangThai).toBe('TRONG');
  });

  it('validates VNPay IPN signature, existence, amount, idempotency (3x), and failure release', async () => {
    const badSig = await request(app)
      .get('/api/v1/payment/vnpay/ipn')
      .query({ vnp_TxnRef: crypto.randomUUID(), vnp_Amount: '8000000', vnp_SecureHash: '0'.repeat(128) });
    expect(badSig.body.RspCode).toBe('97');

    const unknownOrder = await request(app)
      .get('/api/v1/payment/vnpay/ipn')
      .query(buildSignedVnpayIpnQuery({ vnp_TxnRef: crypto.randomUUID() }));
    expect(unknownOrder.body.RspCode).toBe('01');

    const successFixture = await createFixture({ provider: 'VNPAY', amount: 80000 });
    const badAmount = await request(app)
      .get('/api/v1/payment/vnpay/ipn')
      .query(buildSignedVnpayIpnQuery({ vnp_TxnRef: successFixture.externalRef, vnp_Amount: '7900000' }));
    expect(badAmount.body.RspCode).toBe('04');

    const validQuery = buildSignedVnpayIpnQuery({ vnp_TxnRef: successFixture.externalRef, vnp_Amount: '8000000' });
    const first = await request(app).get('/api/v1/payment/vnpay/ipn').query(validQuery);
    const second = await request(app).get('/api/v1/payment/vnpay/ipn').query(validQuery);
    const third = await request(app).get('/api/v1/payment/vnpay/ipn').query(validQuery);

    expect(first.body.RspCode).toBe('00');
    expect(second.body.RspCode).toBe('02');
    expect(third.body.RspCode).toBe('02');

    const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: successFixture.transaction.MaGiaoDich } });
    const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: successFixture.booking.MaPhieuDat } });
    expect(tx.TrangThai).toBe('THANH_CONG');
    expect(bk.TrangThai).toBe('DA_THANH_TOAN');

    const failFixture = await createFixture({ provider: 'VNPAY', amount: 80000 });
    const failRes = await request(app)
      .get('/api/v1/payment/vnpay/ipn')
      .query(buildSignedVnpayIpnQuery({
        vnp_TxnRef: failFixture.externalRef,
        vnp_Amount: '8000000',
        vnp_ResponseCode: '24',
        vnp_TransactionStatus: '02',
      }));
    expect(failRes.body.RspCode).toBe('00');

    const failTx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: failFixture.transaction.MaGiaoDich } });
    const failBk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: failFixture.booking.MaPhieuDat } });
    const failSeat = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: failFixture.seat.MaGheSuatChieu } });
    expect(failTx.TrangThai).toBe('THAT_BAI');
    expect(failBk.TrangThai).toBe('DA_HUY');
    expect(failSeat.TrangThai).toBe('TRONG');
    expect(await prisma.thuMoiLich.count({ where: { MaPhieuDat: successFixture.booking.MaPhieuDat } })).toBe(1);
    expect(await prisma.thuMoiLich.count({ where: { MaPhieuDat: failFixture.booking.MaPhieuDat } })).toBe(0);
    expect(await prisma.thuBienNhan.count({ where: { MaPhieuDat: successFixture.booking.MaPhieuDat } })).toBe(1);
    expect(await prisma.thuBienNhan.count({ where: { MaPhieuDat: failFixture.booking.MaPhieuDat } })).toBe(0);
  });

  it('handles Late Payment Case 1 (HET_HAN booking, seat re-held by Customer B) without touching seats and creates 1 refund', async () => {
    const payosLate = await createFixture({
      provider: 'PAYOS',
      bookingStatus: TrangThaiPhieuDatVe.HET_HAN,
      txStatus: TrangThaiGiaoDich.CHO_XU_LY,
      seatHolderId: customerBAccountId,
    });
    const vnpayLate = await createFixture({
      provider: 'VNPAY',
      bookingStatus: TrangThaiPhieuDatVe.HET_HAN,
      txStatus: TrangThaiGiaoDich.CHO_XU_LY,
      seatHolderId: customerBAccountId,
    });

    payosVerifySpy.mockResolvedValue({
      orderCode: Number(payosLate.externalRef),
      amount: 80000,
      code: '00',
      description: 'Late PayOS',
    });

    await request(app).post('/api/v1/payment/payos/webhook').send({ data: {}, signature: 'sig' });
    await request(app).post('/api/v1/payment/payos/webhook').send({ data: {}, signature: 'sig' });

    const vnpQuery = buildSignedVnpayIpnQuery({ vnp_TxnRef: vnpayLate.externalRef, vnp_Amount: '8000000' });
    await request(app).get('/api/v1/payment/vnpay/ipn').query(vnpQuery);
    await request(app).get('/api/v1/payment/vnpay/ipn').query(vnpQuery);

    for (const fixture of [payosLate, vnpayLate]) {
      expect(await prisma.thuMoiLich.count({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } })).toBe(0);
      expect(await prisma.thuBienNhan.count({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } })).toBe(0);
      const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
      const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } });
      const st = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: fixture.seat.MaGheSuatChieu } });
      const refunds = await prisma.lichSuHoanTien.findMany({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
      expect(tx.TrangThai).toBe('THANH_CONG');
      expect(bk.TrangThai).toBe('HET_HAN');
      expect(st.TrangThai).toBe('DANG_GIU');
      expect(st.MaTaiKhoanGiu).toBe(customerBAccountId);
      expect(refunds).toHaveLength(1);
      expect(refunds[0].TrangThai).toBe('CHO_XU_LY');
    }
  });

  it('handles Late Payment Case 2 (tx already THAT_BAI): late success creates refund, late fail ignores active booking', async () => {
    const latePaid = await createFixture({
      provider: 'PAYOS',
      bookingStatus: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
      txStatus: TrangThaiGiaoDich.THAT_BAI,
      seatHolderId: customerBAccountId,
    });

    payosVerifySpy.mockResolvedValueOnce({
      orderCode: Number(latePaid.externalRef),
      amount: 80000,
      code: '00',
      description: 'Late money on failed tx',
    });

    const paidRes = await request(app)
      .post('/api/v1/payment/payos/webhook')
      .send({ data: {}, signature: 'sig' });
    expect(paidRes.status).toBe(200);

    const paidTx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: latePaid.transaction.MaGiaoDich } });
    const paidBk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: latePaid.booking.MaPhieuDat } });
    const paidSeat = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: latePaid.seat.MaGheSuatChieu } });
    const refunds = await prisma.lichSuHoanTien.findMany({ where: { MaGiaoDich: latePaid.transaction.MaGiaoDich } });
    expect(paidTx.TrangThai).toBe('THANH_CONG');
    expect(paidBk.TrangThai).toBe('CHO_THANH_TOAN');
    expect(paidSeat.MaTaiKhoanGiu).toBe(customerBAccountId);
    expect(refunds).toHaveLength(1);

    // Late failure on old THAT_BAI attempt (e.g. after switching provider) must not cancel active booking
    const lateFail = await createFixture({
      provider: 'VNPAY',
      bookingStatus: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
      txStatus: TrangThaiGiaoDich.THAT_BAI,
      seatHolderId: customerAAccountId,
    });
    const failRes = await request(app)
      .get('/api/v1/payment/vnpay/ipn')
      .query(buildSignedVnpayIpnQuery({
        vnp_TxnRef: lateFail.externalRef,
        vnp_Amount: '8000000',
        vnp_ResponseCode: '24',
        vnp_TransactionStatus: '02',
      }));
    expect(failRes.body.RspCode).toBe('02');

    const activeBk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: lateFail.booking.MaPhieuDat } });
    const activeSeat = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: lateFail.seat.MaGheSuatChieu } });
    expect(activeBk.TrangThai).toBe('CHO_THANH_TOAN');
    expect(activeSeat.TrangThai).toBe('DANG_GIU');
  });

  it('creates an auto-refund on duplicate payment when booking is ALREADY_CONFIRMED', async () => {
    const fixture = await createFixture({
      provider: 'PAYOS',
      bookingStatus: TrangThaiPhieuDatVe.DA_THANH_TOAN,
      txStatus: TrangThaiGiaoDich.CHO_XU_LY,
      seatStatus: TrangThaiGheSuatChieu.DA_DAT,
      seatHolderId: null,
      seatHoldExpiresAt: null,
    });

    payosVerifySpy.mockResolvedValueOnce({
      orderCode: Number(fixture.externalRef),
      amount: 80000,
      code: '00',
      description: 'Second payment',
    });

    const res = await request(app)
      .post('/api/v1/payment/payos/webhook')
      .send({ data: {}, signature: 'sig' });
    expect(res.status).toBe(200);

    const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
    const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } });
    const refunds = await prisma.lichSuHoanTien.findMany({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
    expect(tx.TrangThai).toBe('THANH_CONG');
    expect(bk.TrangThai).toBe('DA_THANH_TOAN');
    expect(refunds).toHaveLength(1);
    expect(refunds[0].TrangThai).toBe('CHO_XU_LY');
  });

  it('does not wipe a Customer active hold when a Counter TAI_QUAY PayOS payment fails', async () => {
    const fixture = await createFixture({
      provider: 'PAYOS',
      channel: 'TAI_QUAY',
      bookingStatus: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
      txStatus: TrangThaiGiaoDich.CHO_XU_LY,
      seatStatus: TrangThaiGheSuatChieu.DANG_GIU,
      seatHolderId: customerBAccountId,
    });

    payosVerifySpy.mockResolvedValueOnce({
      orderCode: Number(fixture.externalRef),
      amount: 80000,
      code: '01',
      description: 'Cancelled counter payment',
    });

    const res = await request(app)
      .post('/api/v1/payment/payos/webhook')
      .send({ data: {}, signature: 'sig' });
    expect(res.status).toBe(200);

    const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
    const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } });
    const seat = await prisma.gheSuatChieu.findUniqueOrThrow({ where: { MaGheSuatChieu: fixture.seat.MaGheSuatChieu } });
    expect(tx.TrangThai).toBe('THAT_BAI');
    expect(bk.TrangThai).toBe('DA_HUY');
    expect(seat.TrangThai).toBe('DANG_GIU');
    expect(seat.MaTaiKhoanGiu).toBe(customerBAccountId);
  });
});
