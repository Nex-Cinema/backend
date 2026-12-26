import { getChiTietLichSu, getLichSuGiaoDich } from '../../src/modules/booking/history/lichsu.service';
import { env } from '../../src/config/env';
import prisma from '../../src/config/prisma';
import { bookingDomainService, processBookingCalendarMail } from '../../src/modules/booking';
import { toCinemaWallClockDate } from '../../src/utils/showtimeDateTime';
import { cleanupTestData, createTestCustomer, createTestMovie, createTicketDetailForMovie } from '../helpers';

describe('transactional booking invitations (MySQL)', () => {
  const organizer = 'cinema@example.test';
  const originalEnv = { ...env };
  const mailer = { organizer, send: jest.fn() };
  const drain = () => processBookingCalendarMail(mailer);
  let bookingId: string;
  let customerId: string;
  let accountId: string;
  let showId: string;

  const invitation = () => prisma.thuMoiLich.findUniqueOrThrow({ where: { MaPhieuDat: bookingId } });
  const makeDue = () => prisma.thuMoiLich.update({
    where: { MaPhieuDat: bookingId }, data: { ThuLaiLuc: new Date(0) },
  });
  const confirm = () => prisma.$transaction((tx) =>
    bookingDomainService.confirmBookingFromPayment(tx, {
      maPhieuDat: bookingId, maTaiKhoan: accountId, now: new Date(),
    }),
  );
  const approveRefund = () => prisma.$transaction((tx) =>
    bookingDomainService.finalizeBookingRefundApproved(tx, { maPhieuDat: bookingId, allowFromPaid: true }),
  );
  const changeEmail = () => prisma.taiKhoan.update({
    where: { MaTaiKhoan: accountId }, data: { Email: 'updated@example.test' },
  });

  beforeEach(async () => {
    Object.assign(env, {
      SMTP_HOST: 'smtp.example.test', SMTP_PORT: 587, SMTP_USER: organizer, SMTP_PASS: 'test',
      SMTP_FROM: `NexCinema <${organizer}>`, BOOKING_CALENDAR_EMAIL_ENABLED: true,
    });
    mailer.send.mockResolvedValue(undefined);
    await cleanupTestData();
    const customer = await createTestCustomer('calendar_guest');
    accountId = customer.MaTaiKhoan;
    const movie = await createTestMovie();
    const detail = await createTicketDetailForMovie(movie.MaPhim);
    bookingId = detail.MaPhieuDat;
    const pending = await prisma.phieuDatVe.update({
      where: { MaPhieuDat: bookingId }, data: { TrangThai: 'CHO_THANH_TOAN' },
    });
    customerId = pending.MaKhachHang!;
    const hold = {
      TrangThai: 'DANG_GIU' as const, MaTaiKhoanGiu: accountId,
      ThoiGianGiuGhe: new Date(Date.now() + 300_000),
    };
    const held = await prisma.gheSuatChieu.update({
      where: { MaGheSuatChieu: detail.MaGheSuatChieu }, data: hold, include: { Ghe: true },
    });
    showId = held.MaSuatChieu;
    const future = toCinemaWallClockDate(new Date(Date.now() + 86_400_000));
    await prisma.suatChieu.update({
      where: { MaSuatChieu: showId }, data: { NgayChieu: future, GioChieu: future },
    });
    const couple = await prisma.ghe.create({
      data: {
        ViTriDay: 'B', ViTriCot: 3, DoRongCot: 2,
        MaPhong: held.Ghe.MaPhong, MaLoaiGhe: held.Ghe.MaLoaiGhe,
      },
    });
    const second = await prisma.gheSuatChieu.create({
      data: { MaSuatChieu: showId, MaGhe: couple.MaGhe, GiaVe: 100000, ...hold },
    });
    await prisma.chiTietDatVe.create({
      data: { MaPhieuDat: bookingId, MaGheSuatChieu: second.MaGheSuatChieu, GiaVe: 100000 },
    });
  });

  afterAll(async () => {
    Object.assign(env, originalEnv);
    await cleanupTestData();
    await prisma.$disconnect();
  });

  it('rolls back the invitation together with a failed checkout and permits payment when SMTP is off', async () => {
    await expect(prisma.$transaction(async (tx) => {
      await bookingDomainService.confirmBookingFromPayment(tx, {
        maPhieuDat: bookingId, maTaiKhoan: accountId, now: new Date(),
      });
      expect(await tx.thuMoiLich.count()).toBe(1);
      throw new Error('aborted payment');
    })).rejects.toThrow('aborted payment');
    expect(await prisma.thuMoiLich.count()).toBe(0);
    Object.assign(env, { SMTP_PASS: undefined });
    expect(await confirm()).toMatchObject({ outcome: 'CONFIRMED' });
    expect(await prisma.thuMoiLich.count()).toBe(0);
  });

  it('sends one invite across multiple workers and withdraws it at the original address after refund', async () => {
    expect(await confirm()).toMatchObject({ outcome: 'CONFIRMED' });
    expect(await confirm()).toMatchObject({ outcome: 'ALREADY_CONFIRMED' });
    await Promise.all([drain(), drain(), drain()]);
    await drain();
    expect(mailer.send).toHaveBeenCalledTimes(1);
    const request = mailer.send.mock.calls[0][0];
    const row = await invitation();
    expect(row.DaMoiLuc).toBeInstanceOf(Date);
    expect(row.ThuLaiLuc).toBeNull();
    expect(request.to).toEqual('calendar_guest@test.com');
    expect(request.icalEvent.method).toBe('REQUEST');
    expect(request.text).toContain('Ghế A1, B3–B4');
    expect(JSON.stringify(request)).not.toContain(bookingId);
    expect(JSON.stringify(request)).not.toContain(accountId);
    expect(request.icalEvent.content).toContain(`UID:${row.MaLoiMoi}@example.test`);
    await changeEmail();
    await approveRefund();
    await approveRefund();
    await drain();
    await drain();
    expect(mailer.send).toHaveBeenCalledTimes(2);
    const cancel = mailer.send.mock.calls[1][0];
    expect(cancel.to).toBe(request.to);
    expect(cancel.icalEvent.method).toBe('CANCEL');
    expect(cancel.icalEvent.content).toContain(`UID:${row.MaLoiMoi}@example.test`);
    expect((await invitation()).DaHuyLuc).toBeInstanceOf(Date);
  });

  it('shares one calendar UID across history, ticket details and email without exposing addresses', async () => {
    await confirm();
    const uid = `${(await invitation()).MaLoiMoi}@example.test`;
    const detail = () => getChiTietLichSu(bookingId, accountId);
    expect((await detail()).LoiMoiLich).toEqual({ UID: uid, TrangThai: 'CHO_GUI' });
    await drain();
    const history = await getLichSuGiaoDich(accountId, { page: 1, limit: 10 });
    expect(history.items[0].LoiMoiLich).toEqual({ UID: uid, TrangThai: 'DA_GUI' });
    expect((await detail()).LoiMoiLich).toEqual(history.items[0].LoiMoiLich);
    expect(mailer.send.mock.calls[0][0].icalEvent.content).toContain(`UID:${uid}\r\n`);
    await approveRefund();
    expect((await detail()).LoiMoiLich).toBeNull();
  });

  it('preserves the refund while SMTP accepts an in-flight invitation', async () => {
    await confirm();
    mailer.send.mockImplementationOnce(approveRefund);
    await drain();
    expect(await invitation()).toMatchObject({
      DaMoiLuc: expect.any(Date), HuyLuc: expect.any(Date), KhoaDen: null, ThuLaiLuc: expect.any(Date),
    });
    await drain();
    expect(mailer.send.mock.calls.map(([m]) => m.icalEvent.method)).toEqual(['REQUEST', 'CANCEL']);
  });

  it('waits during refund review and resumes the invitation only after rejection', async () => {
    await confirm();
    await prisma.$transaction((tx) => bookingDomainService.markBookingPendingRefund(tx, {
      maPhieuDat: bookingId, maKhachHang: customerId, now: new Date(),
    }));
    await drain();
    expect(mailer.send).not.toHaveBeenCalled();
    expect(await invitation()).toMatchObject({ HuyLuc: null, ThuLaiLuc: expect.any(Date), SoLanThu: 0 });
    await prisma.$transaction((tx) => bookingDomainService.restoreBookingFromRejectedRefund(tx, {
      maPhieuDat: bookingId,
    }));
    await makeDue();
    await drain();
    expect(mailer.send).toHaveBeenCalledTimes(1);
    expect(mailer.send.mock.calls[0][0].icalEvent.method).toBe('REQUEST');
  });

  it.each(['refunded', 'email changed', 'expired'])('skips a never-delivered invite when %s', async (reason) => {
    await confirm();
    if (reason === 'refunded') await approveRefund();
    if (reason === 'email changed') await changeEmail();
    if (reason === 'expired') {
      await prisma.suatChieu.update({ where: { MaSuatChieu: showId }, data: { NgayChieu: new Date(0) } });
    }
    await drain();
    expect(mailer.send).not.toHaveBeenCalled();
    expect(await invitation()).toMatchObject({ DaMoiLuc: null, ThuLaiLuc: null, KhoaDen: null });
  });

  it('respects worker leases, retries SMTP errors with a stable id and leaves paid seats intact', async () => {
    await confirm();
    await prisma.thuMoiLich.update({
      where: { MaPhieuDat: bookingId }, data: { KhoaDen: new Date(Date.now() + 90_000) },
    });
    await drain();
    expect(mailer.send).not.toHaveBeenCalled();
    await prisma.thuMoiLich.update({ where: { MaPhieuDat: bookingId }, data: { KhoaDen: new Date(0) } });
    const logs = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mailer.send.mockRejectedValueOnce(new Error('SMTP error at calendar_guest@test.com'));
    await drain();
    await drain();
    expect(mailer.send).toHaveBeenCalledTimes(1);
    const failed = await invitation();
    expect(failed.ThuLaiLuc!.getTime()).toBeGreaterThan(Date.now());
    expect(failed.KhoaDen).toBeNull();
    expect(JSON.stringify(logs.mock.calls)).not.toContain('@test.com');
    expect(await prisma.gheSuatChieu.count({ where: { TrangThai: 'DA_DAT' } })).toBe(2);
    await makeDue();
    await drain();
    expect(mailer.send).toHaveBeenCalledTimes(2);
    expect(mailer.send.mock.calls[1][0].messageId).toBe(mailer.send.mock.calls[0][0].messageId);
    expect(await invitation()).toMatchObject({ SoLanThu: 2, ThuLaiLuc: null, DaMoiLuc: expect.any(Date) });
  });

  it('stops after five failed attempts', async () => {
    await confirm();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mailer.send.mockRejectedValue(new Error('offline'));
    for (let i = 0; i < 5; i++) {
      await makeDue();
      await drain();
    }
    expect(await invitation()).toMatchObject({ SoLanThu: 5, ThuLaiLuc: null, DaMoiLuc: null, KhoaDen: null });
    expect((await getChiTietLichSu(bookingId, accountId)).LoiMoiLich?.TrangThai).toBe('KHONG_GUI');
  });
});
