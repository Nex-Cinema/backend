import type { Prisma } from '@prisma/client';
import { isMailbox, receiptSettings } from '../bookingMail';

export async function queueReceipt(
  tx: Prisma.TransactionClient,
  bookingId: string,
  paymentId: string,
  email: string,
  now: Date,
): Promise<void> {
  const settings = receiptSettings();
  if (!settings || !isMailbox(email)) return;
  await tx.thuBienNhan.create({
    data: {
      MaPhieuDat: bookingId,
      MaGiaoDich: paymentId,
      Email: email,
      NguoiGui: settings.organizer,
      NgayTao: now,
      ThuLaiLuc: now,
    },
  });
}
