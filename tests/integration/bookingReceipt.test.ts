import nodemailer from 'nodemailer';
import request from 'supertest';
import app from '../../src/app';
import { env } from '../../src/config/env';
import prisma from '../../src/config/prisma';
import { bookingDomainService, processBookingCalendarMail, processBookingReceiptMail } from '../../src/modules/booking';
import { loadReceipt } from '../../src/modules/booking/receipt/receipt.service';
import { signAccessToken } from '../../src/utils/jwt';
import { cleanupTestData, createTestAdmin, createTestCustomer, createTestMovie, createTicketDetailForMovie } from '../helpers';

describe('private booking receipts (MySQL)', () => {
  const previous = { ...env };
  const organizer = 'cinema@example.test';
  const mailer = { organizer, send: jest.fn() };
  const drain = () => processBookingReceiptMail(mailer);
  let bookingId: string;
  let paymentId: string;
  let accountId: string;
  let owner: string;
  let customerPath: string;

  const token = (a: { MaTaiKhoan: string; TenDangNhap: string; VaiTro: string }) =>
    'Bearer ' + signAccessToken({ maTaiKhoan: a.MaTaiKhoan, tenDangNhap: a.TenDangNhap, vaiTro: a.VaiTro });
  const confirm = () => prisma.$transaction(tx => bookingDomainService.confirmBookingFromPayment(tx, {
    maPhieuDat: bookingId, maGiaoDich: paymentId, maTaiKhoan: accountId, now: new Date(),
  }));
  const queue = () => prisma.thuBienNhan.findUniqueOrThrow({ where: { MaPhieuDat: bookingId } });
  const retryNow = () => prisma.thuBienNhan.update({
    where: { MaPhieuDat: bookingId }, data: { ThuLaiLuc: new Date(0) },
  });
  const history = () => request(app).get(customerPath.replace('/bien-nhan', '')).set('Authorization', owner);
  const download = () => request(app).get(customerPath).set('Authorization', owner);

  beforeEach(async () => {
    Object.assign(env, {
      SMTP_HOST: 'smtp.example.test', SMTP_PORT: 587, SMTP_USER: organizer, SMTP_PASS: 'local-fixture',
      SMTP_FROM: organizer, BOOKING_RECEIPT_EMAIL_ENABLED: true, BOOKING_CALENDAR_EMAIL_ENABLED: true,
    });
    mailer.send.mockResolvedValue(undefined);
    await cleanupTestData();
    const customer = await createTestCustomer('receipt_guest');
    accountId = customer.MaTaiKhoan;
    owner = token(customer);
    const movie = await createTestMovie({ TenPhim: 'Mưa <giữa> Sài Gòn' });
    const item = await createTicketDetailForMovie(movie.MaPhim);
    bookingId = item.MaPhieuDat;
    customerPath = `/api/v1/lich-su-giao-dich/${bookingId}/bien-nhan`;
    await prisma.phieuDatVe.update({
      where: { MaPhieuDat: bookingId }, data: { TrangThai: 'CHO_THANH_TOAN' },
    });
    const seat = await prisma.gheSuatChieu.update({
      where: { MaGheSuatChieu: item.MaGheSuatChieu },
      data: { TrangThai: 'DANG_GIU', MaTaiKhoanGiu: accountId, ThoiGianGiuGhe: new Date(Date.now() + 60_000) },
    });
    await prisma.ghe.update({
      where: { MaGhe: seat.MaGhe }, data: { ViTriDay: 'E', ViTriCot: 3, DoRongCot: 2, SucChua: 2 },
    });
    await prisma.suatChieu.update({
      where: { MaSuatChieu: seat.MaSuatChieu },
      data: { NgayChieu: new Date(Date.now() + 172_800_000), GioChieu: new Date('1970-01-01T19:30Z') },
    });
    const tx = await prisma.giaoDich.create({
      data: { MaPhieuDat: bookingId, PhuongThuc: 'VNPAY', SoTien: 50000, TrangThai: 'THANH_CONG' },
    });
    paymentId = tx.MaGiaoDich;
  });

  afterAll(async () => {
    Object.assign(env, previous);
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it('scopes the PDF to the purchaser, also on the print query, and keeps it out of caches', async () => {
    const other = token(await createTestCustomer('receipt_other'));
    const admin = token(await createTestAdmin('receipt_admin'));
    await download().expect(404);
    await confirm();
    await request(app).get(customerPath).expect(401);
    await request(app).get(customerPath).set('Authorization', other).expect(404);
    await request(app).get(customerPath).set('Authorization', admin).expect(403);
    await request(app).get(`/api/v1/admin/ban-ve-tai-quay/${bookingId}/bien-nhan?format=print`)
      .set('Authorization', admin).expect(404);
    const pdf = await download().query({ format: 'print' }).expect(200);
    expect(pdf.headers['content-type']).toMatch(/^application\/pdf/);
    expect(pdf.headers['cache-control']).toContain('no-store');
    expect(pdf.headers['content-disposition']).toMatch(/attachment; filename="NexCinema-Bien-nhan-[A-F0-9]{8}\.pdf"/);
    expect(pdf.headers['content-disposition']).not.toContain(bookingId);
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('sends one inline QR and PDF for the group, independently of the shareable invitation', async () => {
    await confirm();
    expect((await history()).body.data.TrangThaiGuiBienNhan).toBe('CHO_GUI');
    await Promise.all([drain(), drain(), drain()]);
    await drain();
    expect(mailer.send).toHaveBeenCalledTimes(1);
    const message = mailer.send.mock.calls[0][0];
    expect(message.to).toBe('receipt_guest@test.com');
    expect(message.html).toContain('Mưa &lt;giữa&gt; Sài Gòn');
    expect(message.text).toContain('E3–E4');
    expect(message.text).toContain('50.000 ₫');
    expect(message.html).not.toContain(bookingId);
    expect(message.icalEvent).toBeUndefined();
    const [qr, pdf] = message.attachments;
    expect(message.html).toContain(`cid:${qr.cid}`);
    expect(qr.content.toString('hex', 0, 8)).toBe('89504e470d0a1a0a');
    expect(pdf.content.toString('utf8', 0, 5)).toBe('%PDF-');
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
    const raw = (await transport.sendMail(message)).message.toString();
    expect(raw).toContain('Content-Disposition: inline; filename=NexCinema-QR.png');
    expect(raw).toContain('Content-Type: application/pdf');
    expect(raw).not.toContain('text/calendar');
    expect((await queue()).DaGuiLuc).toBeInstanceOf(Date);
    expect((await history()).body.data.TrangThaiGuiBienNhan).toBe('DA_GUI');
    await processBookingCalendarMail(mailer);
    expect(mailer.send).toHaveBeenCalledTimes(2);
    const invitation = mailer.send.mock.calls[1][0];
    expect(invitation.icalEvent.method).toBe('REQUEST');
    expect(invitation.attachments).toBeUndefined();
    expect(JSON.stringify(invitation)).not.toContain(bookingId);
  });

  it('retries just the receipt, with the same message id, after an SMTP failure', async () => {
    await confirm();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mailer.send.mockRejectedValueOnce(new Error('offline'));
    await drain();
    await processBookingCalendarMail(mailer);
    await drain();
    expect(mailer.send).toHaveBeenCalledTimes(2);
    const failure = await queue();
    expect(failure.ThuLaiLuc!.getTime()).toBeGreaterThan(Date.now());
    expect(failure.SoLanThu).toBe(1);
    await retryNow();
    await drain();
    await processBookingCalendarMail(mailer);
    expect(mailer.send).toHaveBeenCalledTimes(3);
    expect(mailer.send.mock.calls[0][0].messageId).toEqual(mailer.send.mock.calls[2][0].messageId);
    expect((await queue()).SoLanThu).toBe(2);
  });

  it.each(['changed email', 'refunded', 'failed payment', 'simulated', 'amount mismatch'])(
    'does not release a QR by mail for %s',
    async (reason) => {
      await confirm();
      const where = { MaGiaoDich: paymentId };
      if (reason === 'changed email') {
        await prisma.taiKhoan.update({ where: { MaTaiKhoan: accountId }, data: { Email: 'elsewhere@example.test' } });
      }
      if (reason === 'refunded') {
        await prisma.$transaction(tx => bookingDomainService.finalizeBookingRefundApproved(tx, {
          maPhieuDat: bookingId, allowFromPaid: true,
        }));
      }
      if (reason === 'failed payment') await prisma.giaoDich.update({ where, data: { TrangThai: 'THAT_BAI' } });
      if (reason === 'simulated') await prisma.giaoDich.update({
        where, data: { PhuongThuc: 'TIEN_MAT', MaGiaoDichNgoai: 'REF_1700000000000_1234' },
      });
      if (reason === 'amount mismatch') await prisma.giaoDich.update({ where, data: { SoTien: 30000 } });
      await drain();
      expect(mailer.send).not.toHaveBeenCalled();
      expect((await queue()).ThuLaiLuc).toBeNull();
      await download().expect(reason === 'changed email' ? 200 : 404);
    },
  );

  it('suspends receipts under refund review and omits admission credentials after use', async () => {
    await confirm();
    const where = { MaPhieuDat: bookingId };
    await prisma.phieuDatVe.update({ where, data: { TrangThai: 'CHO_HOAN_TIEN' } });
    await drain();
    expect((await queue()).SoLanThu).toBe(0);
    expect(mailer.send).not.toHaveBeenCalled();
    await download().expect(404);
    await prisma.phieuDatVe.update({ where, data: { TrangThai: 'DA_THANH_TOAN', DaCheckIn: true } });
    await retryNow();
    await drain();
    expect(mailer.send.mock.calls[0][0].attachments).toHaveLength(1);
    expect(await loadReceipt(bookingId, { kind: 'customer', accountId })).toMatchObject({
      admission: 'used', qr: null, seats: [{ label: 'E3–E4', guests: 2, amount: 50000 }],
    });
    await download().expect(200);
  });

  it.each([true, false])('honors receipt email setting %p independently from calendar and downloads', async (on) => {
    Object.assign(env, { BOOKING_RECEIPT_EMAIL_ENABLED: on, BOOKING_CALENDAR_EMAIL_ENABLED: !on });
    await confirm();
    expect(await prisma.thuBienNhan.count()).toBe(on ? 1 : 0);
    expect(await prisma.thuMoiLich.count()).toBe(on ? 0 : 1);
    await download().expect(200);
  });
});
