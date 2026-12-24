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
import {
  buildVNPayQueryDrResponseSignData,
  generateVNPaySecureHash,
  type VNPayQueryDrResponse,
} from '../../src/utils/vnpay.util';
import {
  cleanupTestData,
  createTestAdmin,
  createTestCustomer,
  loginAndGetToken,
} from '../helpers';

describe('PR P3 VNPay return URL, querydr sync & Admin reconciliation (real MySQL)', () => {
  let adminToken: string;
  let customerAAccountId: string;
  let customerAId: string;
  let customerAToken: string;
  let customerBAccountId: string;
  let showtimeId: string;
  let roomId: string;
  let seatTypeId: string;
  let seatCounter = 0;
  let orderCodeCounter = 700000000000;

  let payosGetSpy: jest.SpyInstance;
  const originalFetch = global.fetch;

  const originalEnvValues = {
    PAYOS_CLIENT_ID: env.PAYOS_CLIENT_ID,
    PAYOS_API_KEY: env.PAYOS_API_KEY,
    PAYOS_CHECKSUM_KEY: env.PAYOS_CHECKSUM_KEY,
    VNPAY_TMN_CODE: env.VNPAY_TMN_CODE,
    VNPAY_HASH_SECRET: env.VNPAY_HASH_SECRET,
    VNPAY_FRONTEND_RETURN_URL: env.VNPAY_FRONTEND_RETURN_URL,
    VNPAY_API_URL: env.VNPAY_API_URL,
  };

  const nextOrderCode = () => {
    orderCodeCounter += 1;
    return orderCodeCounter;
  };

  const signQueryDrResponse = (response: VNPayQueryDrResponse): VNPayQueryDrResponse => {
    const hash = crypto
      .createHmac('sha512', env.VNPAY_HASH_SECRET)
      .update(Buffer.from(buildVNPayQueryDrResponseSignData(response), 'utf-8'))
      .digest('hex');
    return { ...response, vnp_SecureHash: hash };
  };

  const mockQueryDrFetch = (response: VNPayQueryDrResponse) => {
    const signed = signQueryDrResponse(response);
    const mock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => signed,
    });
    global.fetch = mock as unknown as typeof fetch;
    return mock;
  };

  const buildSignedReturnQuery = (overrides: Record<string, string>) => {
    const params: Record<string, string> = {
      vnp_TmnCode: env.VNPAY_TMN_CODE,
      vnp_Amount: '8500000',
      vnp_ResponseCode: '00',
      vnp_TransactionStatus: '00',
      vnp_TxnRef: crypto.randomUUID(),
      ...overrides,
    };
    params.vnp_SecureHash = generateVNPaySecureHash(params, env.VNPAY_HASH_SECRET);
    return params;
  };

  const createFixture = async (params: {
    provider: PhuongThucThanhToan;
    bookingStatus?: TrangThaiPhieuDatVe;
    txStatus?: TrangThaiGiaoDich;
    seatStatus?: TrangThaiGheSuatChieu;
    seatHolderId?: string | null;
    externalRef?: string | null;
    amount?: number;
  }) => {
    const amount = params.amount ?? 85000;
    seatCounter += 1;
    const seatRow = await prisma.ghe.create({
      data: {
        ViTriDay: 'C',
        ViTriCot: seatCounter,
        MaPhong: roomId,
        MaLoaiGhe: seatTypeId,
      },
    });
    const seat = await prisma.gheSuatChieu.create({
      data: {
        MaSuatChieu: showtimeId,
        MaGhe: seatRow.MaGhe,
        TrangThai: params.seatStatus ?? TrangThaiGheSuatChieu.DANG_GIU,
        GiaVe: amount,
        MaTaiKhoanGiu: params.seatHolderId !== undefined ? params.seatHolderId : customerAAccountId,
        ThoiGianGiuGhe: new Date(Date.now() + 10 * 60 * 1000),
      },
    });

    const booking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: customerAId,
        KenhDat: 'TRUC_TUYEN',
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
      params.externalRef !== undefined
        ? params.externalRef
        : params.provider === 'PAYOS'
          ? String(nextOrderCode())
          : txId;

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

  beforeAll(async () => {
    const mutableEnv = env as unknown as Record<string, unknown>;
    mutableEnv.PAYOS_CLIENT_ID = 'test-payos-client-id';
    mutableEnv.PAYOS_API_KEY = 'test-payos-api-key';
    mutableEnv.PAYOS_CHECKSUM_KEY = 'test-payos-checksum-key';
    mutableEnv.VNPAY_TMN_CODE = 'TESTTMN3';
    mutableEnv.VNPAY_HASH_SECRET = 'test-vnpay-hash-secret-pr3-reconcile';
    mutableEnv.VNPAY_FRONTEND_RETURN_URL = 'https://nexcinema.test/payment/vnpay-return';
    mutableEnv.VNPAY_API_URL = 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction';

    await cleanupTestData();

    await createTestAdmin('pay_rec_admin');
    const customerA = await createTestCustomer('pay_rec_cust_a');
    const customerB = await createTestCustomer('pay_rec_cust_b');
    customerAAccountId = customerA.MaTaiKhoan;
    customerBAccountId = customerB.MaTaiKhoan;

    const customerARec = await prisma.khachHang.findUniqueOrThrow({
      where: { MaTaiKhoan: customerAAccountId },
    });
    customerAId = customerARec.MaKhachHang;

    adminToken = await loginAndGetToken(app, 'pay_rec_admin');
    customerAToken = await loginAndGetToken(app, 'pay_rec_cust_a');

    const movie = await prisma.phim.create({
      data: {
        TenPhim: 'Payment Reconciliation Test Movie',
        TheLoai: 'Drama',
        ThoiLuong: 105,
        NgayKhoiChieu: new Date('2026-06-01'),
        GioiHanTuoi: 'P',
        Trailer: 'https://example.com/trailer',
      },
    });
    const roomType = await prisma.loaiPhong.create({ data: { TenLoaiPhong: 'Standard PR', PhuThu: 0 } });
    const seatMap = await prisma.soDoGhe.create({ data: { TenSoDo: 'PR 20x10', SoHang: 20, SoCot: 10 } });
    const room = await prisma.phongChieu.create({
      data: { TenPhong: 'Room PR 01', MaLoaiPhong: roomType.MaLoaiPhong, MaSoDo: seatMap.MaSoDo },
    });
    const dayType = await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Weekday PR', PhuThu: 0 } });
    const seatType = await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Normal PR', PhuThu: 0 } });
    const showtimeStart = toCinemaWallClockDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
    const showtime = await prisma.suatChieu.create({
      data: {
        MaPhim: movie.MaPhim,
        MaPhong: room.MaPhong,
        MaLoaiNgay: dayType.MaLoaiNgay,
        NgayChieu: showtimeStart,
        GioChieu: showtimeStart,
        GiaVeGoc: 85000,
      },
    });

    roomId = room.MaPhong;
    seatTypeId = seatType.MaLoaiGhe;
    showtimeId = showtime.MaSuatChieu;
  });

  beforeEach(() => {
    payosGetSpy = jest.spyOn(payOS.paymentRequests, 'get');
    global.fetch = originalFetch;
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    const mutableEnv = env as unknown as Record<string, unknown>;
    Object.assign(mutableEnv, originalEnvValues);
    await cleanupTestData();
    await prisma.$disconnect();
  });

  describe('GET /api/v1/payment/vnpay/return (strictly read-only)', () => {
    it('redirects to frontend with status=success without mutating DB on valid signed return', async () => {
      const fixture = await createFixture({ provider: 'VNPAY' });
      const query = buildSignedReturnQuery({ vnp_TxnRef: fixture.externalRef!, vnp_ResponseCode: '00' });

      const res = await request(app).get('/api/v1/payment/vnpay/return').query(query);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(
        `https://nexcinema.test/payment/vnpay-return?maGiaoDich=${fixture.externalRef}&status=success`,
      );

      const tx = await prisma.giaoDich.findUniqueOrThrow({ where: { MaGiaoDich: fixture.transaction.MaGiaoDich } });
      const bk = await prisma.phieuDatVe.findUniqueOrThrow({ where: { MaPhieuDat: fixture.booking.MaPhieuDat } });
      expect(tx.TrangThai).toBe('CHO_XU_LY');
      expect(bk.TrangThai).toBe('CHO_THANH_TOAN');
    });

    it('redirects with status=failed on invalid signature or non-00 response code', async () => {
      const badSigRes = await request(app)
        .get('/api/v1/payment/vnpay/return')
        .query({ vnp_TxnRef: 'ref-1', vnp_ResponseCode: '00', vnp_SecureHash: '0'.repeat(128) });
      expect(badSigRes.status).toBe(302);
      expect(badSigRes.headers.location).toBe(
        'https://nexcinema.test/payment/vnpay-return?maGiaoDich=ref-1&status=failed',
      );

      const cancelQuery = buildSignedReturnQuery({ vnp_TxnRef: 'ref-2', vnp_ResponseCode: '24' });
      const cancelRes = await request(app).get('/api/v1/payment/vnpay/return').query(cancelQuery);
      expect(cancelRes.status).toBe(302);
      expect(cancelRes.headers.location).toBe(
        'https://nexcinema.test/payment/vnpay-return?maGiaoDich=ref-2&status=failed',
      );
    });
  });

  describe('GET /api/v1/payment/vnpay/:maGiaoDich/status (querydr sync)', () => {
    it('keeps transaction CHO_XU_LY when querydr returns 91, pending (01), or amount mismatch', async () => {
      const fixture = await createFixture({ provider: 'VNPAY' });

      mockQueryDrFetch({ vnp_ResponseCode: '91', vnp_TxnRef: fixture.externalRef! });
      const notFoundRes = await request(app)
        .get(`/api/v1/payment/vnpay/${fixture.transaction.MaGiaoDich}/status`)
        .set('Authorization', `Bearer ${customerAToken}`);
      expect(notFoundRes.body.data.status).toBe('CHO_XU_LY');

      mockQueryDrFetch({
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '01',
        vnp_TxnRef: fixture.externalRef!,
      });
      const pendingRes = await request(app)
        .get(`/api/v1/payment/vnpay/${fixture.transaction.MaGiaoDich}/status`)
        .set('Authorization', `Bearer ${customerAToken}`);
      expect(pendingRes.body.data.status).toBe('CHO_XU_LY');

      mockQueryDrFetch({
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_TxnRef: fixture.externalRef!,
        vnp_Amount: '5000000',
      });
      const mismatchRes = await request(app)
        .get(`/api/v1/payment/vnpay/${fixture.transaction.MaGiaoDich}/status`)
        .set('Authorization', `Bearer ${customerAToken}`);
      expect(mismatchRes.body.data.status).toBe('CHO_XU_LY');
    });

    it('confirms booking on verified 00/00 and cancels/releases seat on definitive failure (02)', async () => {
      const okFixture = await createFixture({ provider: 'VNPAY' });
      mockQueryDrFetch({
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_TxnRef: okFixture.externalRef!,
        vnp_Amount: '8500000',
      });
      const okRes = await request(app)
        .get(`/api/v1/payment/vnpay/${okFixture.transaction.MaGiaoDich}/status`)
        .set('Authorization', `Bearer ${customerAToken}`);
      expect(okRes.status).toBe(200);
      expect(okRes.body.data.status).toBe('THANH_CONG');
      expect(okRes.body.data.bookingStatus).toBe('DA_THANH_TOAN');

      const failFixture = await createFixture({ provider: 'VNPAY' });
      mockQueryDrFetch({
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '02',
        vnp_TxnRef: failFixture.externalRef!,
        vnp_Amount: '8500000',
      });
      const failRes = await request(app)
        .get(`/api/v1/payment/vnpay/${failFixture.transaction.MaGiaoDich}/status`)
        .set('Authorization', `Bearer ${customerAToken}`);
      expect(failRes.status).toBe(200);
      expect(failRes.body.data.status).toBe('THAT_BAI');
      expect(failRes.body.data.bookingStatus).toBe('DA_HUY');

      const seat = await prisma.gheSuatChieu.findUniqueOrThrow({
        where: { MaGheSuatChieu: failFixture.seat.MaGheSuatChieu },
      });
      expect(seat.TrangThai).toBe('TRONG');
    });
  });

  describe('POST /api/v1/admin/giao-dich/:maGiaoDich/doi-soat', () => {
    it('enforces admin auth, UUID validation, online provider check, and external reference check', async () => {
      const validFixture = await createFixture({ provider: 'PAYOS', externalRef: null });

      const forbiddenRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${validFixture.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${customerAToken}`);
      expect(forbiddenRes.status).toBe(403);

      const invalidIdRes = await request(app)
        .post('/api/v1/admin/giao-dich/not-a-uuid/doi-soat')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(invalidIdRes.status).toBe(422);

      const missingRefRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${validFixture.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(missingRefRes.status).toBe(400);

      const cashFixture = await createFixture({ provider: 'TIEN_MAT' });
      const cashRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${cashFixture.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(cashRes.status).toBe(400);
    });

    it('reconciles pending PayOS and VNPay transactions and skips already-finalized ones', async () => {
      const payosFixture = await createFixture({ provider: 'PAYOS' });
      payosGetSpy.mockResolvedValueOnce({ status: 'PAID', amount: 85000, amountPaid: 85000 });

      const payosRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${payosFixture.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(payosRes.status).toBe(200);
      expect(payosRes.body.data).toMatchObject({
        previousStatus: 'CHO_XU_LY',
        currentStatus: 'THANH_CONG',
        bookingStatus: 'DA_THANH_TOAN',
        gatewayStatus: 'PAID',
        reconciled: true,
        outcome: 'CONFIRMED',
      });

      const vnpayFixture = await createFixture({ provider: 'VNPAY' });
      const fetchMock = mockQueryDrFetch({
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_TxnRef: vnpayFixture.externalRef!,
        vnp_Amount: '8500000',
      });
      const vnpayRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${vnpayFixture.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(vnpayRes.status).toBe(200);
      expect(vnpayRes.body.data).toMatchObject({
        previousStatus: 'CHO_XU_LY',
        currentStatus: 'THANH_CONG',
        bookingStatus: 'DA_THANH_TOAN',
        reconciled: true,
        outcome: 'CONFIRMED',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Finalized transaction skips external calls
      payosGetSpy.mockClear();
      fetchMock.mockClear();
      const skipRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${payosFixture.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(skipRes.status).toBe(200);
      expect(skipRes.body.data).toMatchObject({
        gatewayStatus: 'SKIPPED_FINALIZED',
        reconciled: false,
        outcome: 'ALREADY_PROCESSED',
      });
      expect(payosGetSpy).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reconciles late-paid THAT_BAI transactions (PayOS & VNPay) into THANH_CONG + auto-refund without touching seats', async () => {
      const payosLate = await createFixture({
        provider: 'PAYOS',
        txStatus: TrangThaiGiaoDich.THAT_BAI,
        bookingStatus: TrangThaiPhieuDatVe.HET_HAN,
        seatHolderId: customerBAccountId,
      });
      const vnpayLate = await createFixture({
        provider: 'VNPAY',
        txStatus: TrangThaiGiaoDich.THAT_BAI,
        bookingStatus: TrangThaiPhieuDatVe.HET_HAN,
        seatHolderId: customerBAccountId,
      });

      payosGetSpy.mockResolvedValueOnce({ status: 'PAID', amount: 85000, amountPaid: 85000 });
      const payosRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${payosLate.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(payosRes.status).toBe(200);
      expect(payosRes.body.data).toMatchObject({
        previousStatus: 'THAT_BAI',
        currentStatus: 'THANH_CONG',
        bookingStatus: 'HET_HAN',
        reconciled: true,
        outcome: 'LATE_PAYMENT_REFUND_CREATED',
      });

      mockQueryDrFetch({
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
        vnp_TxnRef: vnpayLate.externalRef!,
        vnp_Amount: '8500000',
      });
      const vnpayRes = await request(app)
        .post(`/api/v1/admin/giao-dich/${vnpayLate.transaction.MaGiaoDich}/doi-soat`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(vnpayRes.status).toBe(200);
      expect(vnpayRes.body.data).toMatchObject({
        previousStatus: 'THAT_BAI',
        currentStatus: 'THANH_CONG',
        bookingStatus: 'HET_HAN',
        reconciled: true,
        outcome: 'LATE_PAYMENT_REFUND_CREATED',
      });

      for (const fixture of [payosLate, vnpayLate]) {
        const seat = await prisma.gheSuatChieu.findUniqueOrThrow({
          where: { MaGheSuatChieu: fixture.seat.MaGheSuatChieu },
        });
        const refunds = await prisma.lichSuHoanTien.findMany({
          where: { MaGiaoDich: fixture.transaction.MaGiaoDich },
        });
        expect(seat.MaTaiKhoanGiu).toBe(customerBAccountId);
        expect(refunds).toHaveLength(1);
        expect(refunds[0].TrangThai).toBe('CHO_XU_LY');
      }
    });
  });
});
