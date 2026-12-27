import type { Prisma } from '@prisma/client';
import prisma from '../../../config/prisma';
import { milliseconds } from '../../../shared/time';
import { isMailbox, type BookingMailer } from '../bookingMail';
import { loadReceipt } from './receipt.service';
import { buildReceiptMail } from './receiptMail';

const retryMinutes = [1, 5, 15, 60];

const due = (now: Date, sender: string): Prisma.ThuBienNhanWhereInput => ({
  NguoiGui: sender, DaGuiLuc: null, ThuLaiLuc: { lte: now },
  OR: [{ KhoaDen: null }, { KhoaDen: { lte: now } }],
});

async function deliver(bookingId: string, mailer: BookingMailer): Promise<void> {
  const now = new Date();
  const lease = new Date(now.getTime() + milliseconds.minutes(2));
  const claim = await prisma.thuBienNhan.updateMany({
    where: { MaPhieuDat: bookingId, ...due(now, mailer.organizer) }, data: { KhoaDen: lease },
  });
  if (!claim.count) return;

  const owner = { MaPhieuDat: bookingId, KhoaDen: lease, DaGuiLuc: null };
  const row = await prisma.thuBienNhan.findFirst({ where: owner });
  if (!row) return;

  const receipt = await loadReceipt(bookingId, { kind: 'delivery', email: row.Email, paymentId: row.MaGiaoDich }, now);
  let retry: Date | null = null;
  let sent: Date | null = null;
  let attempts = row.SoLanThu;
  if (receipt === 'defer') {
    retry = new Date(now.getTime() + milliseconds.minutes(1));
  } else if (receipt && isMailbox(row.Email)) {
    attempts++;
    try {
      const message = await buildReceiptMail(receipt, row.NguoiGui, row.Email);
      // Recheck the lease and recipient after rendering, before sending a live QR.
      const stillCurrent = await prisma.thuBienNhan.count({ where: {
        ...owner, KhoaDen: { equals: lease, gt: new Date() },
        PhieuDatVe: {
          KhaDung: true, TrangThai: 'DA_THANH_TOAN',
          KhachHang: { KhaDung: true, TaiKhoan: { KhaDung: true, Email: row.Email } },
          ...(receipt.qr && { DaCheckIn: false }),
        },
      } });
      if (stillCurrent) {
        await mailer.send(message);
        sent = new Date();
      } else {
        // State may have changed to a pending refund or check-in. Re-evaluate on the next pass.
        retry = new Date();
        attempts--;
      }
    } catch {
      const minutes = retryMinutes[attempts - 1];
      if (minutes) retry = new Date(Date.now() + milliseconds.minutes(minutes));
      console.warn('[Receipt]', retry ? 'retry scheduled' : 'retry limit reached');
    }
  }

  await prisma.thuBienNhan.updateMany({
    where: owner,
    data: { DaGuiLuc: sent, ThuLaiLuc: retry, KhoaDen: null, SoLanThu: attempts },
  });
}

export async function processBookingReceiptMail(mailer: BookingMailer): Promise<void> {
  const pending = await prisma.thuBienNhan.findMany({
    where: due(new Date(), mailer.organizer),
    select: { MaPhieuDat: true }, orderBy: { ThuLaiLuc: 'asc' }, take: 3,
  });
  await Promise.all(pending.map(async row => {
    try {
      await deliver(row.MaPhieuDat, mailer);
    } catch {
      // A failed worker releases its lease on expiry. Never log QR or mail content.
      console.error('[Receipt] Unable to process queued mail');
    }
  }));
}
