import type { Prisma } from '@prisma/client';
import { calendarSettings, isMailbox } from '../bookingMail';

// Record the invite in the payment transaction. SMTP runs only after commit.
export async function queueTicketInvitation(
  tx: Prisma.TransactionClient,
  bookingId: string,
  email: string | undefined,
  now: Date,
): Promise<void> {
  const settings = calendarSettings();
  if (!settings || !isMailbox(email) || email.toLowerCase() === settings.organizer.toLowerCase()) return;

  await tx.thuMoiLich.create({
    data: {
      MaPhieuDat: bookingId,
      Email: email,
      NguoiGui: settings.organizer,
      NgayTao: now,
      ThuLaiLuc: now,
    },
  });
}

export async function queueTicketCancellation(
  tx: Prisma.TransactionClient,
  bookingId: string,
): Promise<void> {
  const now = new Date();
  // Preserve any in-flight lease. The worker checks whether SMTP accepted the invitation.
  await tx.thuMoiLich.updateMany({
    where: { MaPhieuDat: bookingId, HuyLuc: null },
    data: { HuyLuc: now, ThuLaiLuc: now, SoLanThu: 0 },
  });
}
