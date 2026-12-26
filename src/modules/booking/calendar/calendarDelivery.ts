import { Prisma } from '@prisma/client';
import prisma from '../../../config/prisma';
import { milliseconds } from '../../../shared/time';
import { formatSeatLabel } from '../../../utils/seatPricing';
import { combineShowtimeDateTime } from '../../../utils/showtimeDateTime';
import { buildTicketMail, type TicketEvent } from './calendarEvent';
import { type CalendarMailer, isMailbox } from './calendarMail';

const RETRY_MINUTES = [1, 5, 15, 60];
const LEASE_MS = milliseconds.minutes(2);
const BATCH_SIZE = 5;

const bookingSelect = {
  TrangThai: true,
  KhaDung: true,
  DaCheckIn: true,
  KenhDat: true,
  KhachHang: { select: {
    KhaDung: true, TaiKhoan: { select: { Email: true, KhaDung: true } },
  } },
  ChiTietDatVes: {
    where: { KhaDung: true },
    select: {
      GheSuatChieu: {
        select: {
          Ghe: { select: { ViTriDay: true, ViTriCot: true, DoRongCot: true } },
          SuatChieu: { select: {
            MaSuatChieu: true, KhaDung: true, NgayChieu: true, GioChieu: true,
            PhongChieu: { select: { TenPhong: true } },
            Phim: { select: { TenPhim: true, ThoiLuong: true } },
          } },
        },
      },
    },
  },
} satisfies Prisma.PhieuDatVeSelect;

const include = { PhieuDatVe: { select: bookingSelect } };
type Invitation = Prisma.ThuMoiLichGetPayload<{ include: typeof include }>;

function ticketEvent(row: Invitation, now: Date): TicketEvent | 'defer' | null {
  const booking = row.PhieuDatVe;
  const details = booking.ChiTietDatVes.map((item) => item.GheSuatChieu);
  const show = details[0]?.SuatChieu;
  if (!show || show.Phim.ThoiLuong <= 0 || !isMailbox(row.Email) || row.DaHuyLuc ||
      details.some((detail) => detail.SuatChieu.MaSuatChieu !== show.MaSuatChieu)) return null;

  const start = combineShowtimeDateTime(show.NgayChieu, show.GioChieu);
  if (row.HuyLuc) {
    // Only withdraw an event that was actually sent, using the original attendee.
    if (!row.DaMoiLuc || booking.TrangThai !== 'DA_HUY') return null;
  } else {
    const customer = booking.KhachHang;
    if (row.DaMoiLuc || !booking.KhaDung || booking.DaCheckIn || booking.KenhDat !== 'TRUC_TUYEN' ||
        !customer?.KhaDung || !customer.TaiKhoan.KhaDung || customer.TaiKhoan.Email !== row.Email ||
        !show.KhaDung || start <= now) return null;
    if (booking.TrangThai === 'CHO_HOAN_TIEN') return 'defer';
    if (booking.TrangThai !== 'DA_THANH_TOAN') return null;
  }

  const seats = details.map((detail) => detail.Ghe)
    .sort((a, b) => a.ViTriDay.localeCompare(b.ViTriDay) || a.ViTriCot - b.ViTriCot)
    .map((seat) => formatSeatLabel(seat.ViTriDay, seat.ViTriCot, seat.DoRongCot));

  return {
    id: row.MaLoiMoi, organizer: row.NguoiGui, attendee: row.Email,
    issuedAt: row.HuyLuc ?? row.NgayTao,
    method: row.HuyLuc ? 'CANCEL' : 'REQUEST',
    title: show.Phim.TenPhim, room: show.PhongChieu.TenPhong,
    minutes: show.Phim.ThoiLuong, start, seats,
  };
}

const due = (now: Date, organizer: string): Prisma.ThuMoiLichWhereInput => ({
  NguoiGui: organizer,
  ThuLaiLuc: { lte: now },
  OR: [{ KhoaDen: null }, { KhoaDen: { lte: now } }],
});

async function deliver(bookingId: string, mailer: CalendarMailer): Promise<void> {
  const now = new Date();
  const lease = new Date(now.getTime() + LEASE_MS);
  const claim = await prisma.thuMoiLich.updateMany({
    where: { MaPhieuDat: bookingId, ...due(now, mailer.organizer) },
    data: { KhoaDen: lease },
  });
  if (!claim.count) return;

  const owner = { MaPhieuDat: bookingId, KhoaDen: lease };
  const row = await prisma.thuMoiLich.findFirst({ where: owner, include });
  if (!row) return;

  const event = ticketEvent(row, now);
  let retry: Date | null = null;
  let sent: Date | null = null;
  let attempts = row.SoLanThu;

  if (event === 'defer') {
    retry = new Date(now.getTime() + milliseconds.minutes(1));
  } else if (event) {
    attempts++;
    try {
      await mailer.send(buildTicketMail(event));
      sent = new Date();
    } catch {
      const delay = RETRY_MINUTES[attempts - 1];
      if (delay) retry = new Date(Date.now() + milliseconds.minutes(delay));
      // SMTP errors may contain the full recipient or the server response.
      console.warn('[Calendar]', event.method, retry ? 'retry scheduled' : 'retry limit reached');
    }
  }

  const recorded = await prisma.thuMoiLich.updateMany({
    where: { ...owner, HuyLuc: row.HuyLuc },
    data: {
      KhoaDen: null, ThuLaiLuc: retry, SoLanThu: attempts,
      ...(sent && (row.HuyLuc ? { DaHuyLuc: sent } : { DaMoiLuc: sent })),
    },
  });
  if (!recorded.count && !row.HuyLuc) {
    // Refund committed while SMTP was working. Do not overwrite its cancellation.
    await prisma.thuMoiLich.updateMany({
      where: { ...owner, HuyLuc: { not: null } },
      data: { KhoaDen: null, DaMoiLuc: sent },
    });
  }
}

export async function processBookingCalendarMail(mailer: CalendarMailer): Promise<void> {
  const pending = await prisma.thuMoiLich.findMany({
    where: due(new Date(), mailer.organizer),
    select: { MaPhieuDat: true },
    orderBy: { ThuLaiLuc: 'asc' },
    take: BATCH_SIZE,
  });
  await Promise.all(pending.map(async ({ MaPhieuDat }) => {
    try {
      await deliver(MaPhieuDat, mailer);
    } catch {
      // A crashed or disconnected worker frees its claim when the lease expires.
      console.error('[Calendar] Unable to process queued mail');
    }
  }));
}
