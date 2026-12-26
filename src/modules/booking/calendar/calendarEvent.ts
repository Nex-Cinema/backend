import type { SendMailOptions } from 'nodemailer';
import { milliseconds } from '../../../shared/time';
import { formatCinemaDateTime } from '../../../utils/showtimeDateTime';

export interface TicketEvent {
  id: string;
  organizer: string;
  attendee: string;
  method: 'REQUEST' | 'CANCEL';
  issuedAt: Date;
  start: Date;
  minutes: number;
  title: string;
  room: string;
  seats: string[];
}

const utc = (date: Date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
const calendarText = (text: string) => text.replace(/[\\,;]/g, '\\$&').replace(/\r\n?|\n/g, '\\n');
const htmlText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// RFC 5545 lines are limited to 75 octets, including the continuation space.
// Iterating by code point keeps Vietnamese and emoji intact.
function fold(line: string): string {
  let result = '';
  let bytes = 0;
  for (const char of line) {
    const length = Buffer.byteLength(char);
    if (bytes + length > 75) {
      result += '\r\n ';
      bytes = 1;
    }
    result += char;
    bytes += length;
  }
  return result;
}

export const calendarUid = (id: string, organizer: string) => `${id}@${organizer.split('@')[1]}`;

export function buildTicketMail(event: TicketEvent) {
  const { method, organizer, attendee, start, minutes } = event;
  const cancelled = method === 'CANCEL';
  const title = oneLine(event.title);
  const room = oneLine(event.room);
  const seats = event.seats.map(oneLine).join(', ');
  const end = new Date(start.getTime() + milliseconds.minutes(minutes));
  const when = formatCinemaDateTime(start);
  const [startTime, day] = when.split(' ');
  const [endTime, endDay] = formatCinemaDateTime(end).split(' ');
  const timeRange = day === endDay
    ? `${startTime} – ${endTime} · ${day}`
    : `${when} – ${endTime} ${endDay}`;
  const heading = cancelled ? 'Đã hủy vé' : 'Đã xác nhận vé';
  const note = cancelled
    ? 'Vé đã được hủy. Bạn có thể xóa suất chiếu này khỏi lịch nếu vẫn thấy sự kiện.'
    : 'Chọn “Có” (Yes) để lưu suất chiếu vào lịch. Nếu không thấy nút này, hãy mở tệp NexCinema.ics đính kèm.';
  const reminder = cancelled ? '' : 'Phản hồi trên lịch không làm thay đổi vé của bạn.';
  const ticket = cancelled ? '' : 'Khi đến rạp, mở “Vé của tôi” trên NexCinema để xuất trình mã QR.';
  const description = [`Ghế ${seats}`, ticket || note].join('\n');
  const content = [
    'BEGIN:VCALENDAR',
    'PRODID:-//NexCinema//Cinema Tickets//VI',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${calendarUid(event.id, organizer)}`,
    `DTSTAMP:${utc(event.issuedAt)}`,
    `DTSTART:${utc(start)}`,
    `DTEND:${utc(end)}`,
    `SEQUENCE:${cancelled ? 1 : 0}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    'CLASS:PRIVATE',
    `ORGANIZER;CN=NexCinema:mailto:${organizer}`,
    cancelled
      ? `ATTENDEE:mailto:${attendee}`
      : `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${attendee}`,
    `SUMMARY:${calendarText(`NexCinema · ${title}`)}`,
    `LOCATION:${calendarText(`NexCinema · ${room}`)}`,
    `DESCRIPTION:${calendarText(description)}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].map(fold).join('\r\n');

  const subject = `${heading} · ${title} · ${when}`;
  const details = [
    `${when} (giờ Việt Nam) · ${minutes} phút`,
    `${room} · Ghế ${seats}`,
  ];
  const text = [`NexCinema · ${heading} · ${title}`, ...details, note, reminder, ticket].filter(Boolean).join('\n');
  const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NexCinema · ${htmlText(subject)}</title></head>
<body style="margin:0;background:#f5f5f6;color:#18181b;font:16px/1.5 Arial,sans-serif">
  <div style="max-width:500px;margin:0 auto;padding:24px 16px">
    <div style="background:#fff;border:1px solid #e4e4e7;border-radius:18px;overflow:hidden">
      <div style="background:#18181b;padding:16px 24px;color:white;font-size:20px;font-weight:bold"><span style="color:#ff5265">Nex</span>Cinema</div>
      <div style="padding:24px;overflow-wrap:anywhere">
        <div style="font-size:13px;font-weight:bold;letter-spacing:1px;color:#bc1228;text-transform:uppercase">${heading}</div>
        <h1 style="font-size:26px;line-height:1.25;margin:8px 0 18px">${htmlText(title)}</h1>
        <strong style="font-size:18px">${timeRange}</strong>
        <div style="font-size:14px;color:#52525b;margin:2px 0 12px">Giờ Việt Nam · ${minutes} phút</div>
        <strong>${htmlText(details[1])}</strong>
        <div style="margin-top:22px;border-top:1px dashed #d4d4d8;padding-top:18px">${note}</div>
        ${reminder ? `<p style="margin:8px 0 0;color:#52525b;font-size:14px">${reminder}</p>` : ''}
        ${ticket ? `<p style="margin:18px 0 0">${ticket}</p>` : ''}
      </div>
    </div>
  </div>
</body></html>`;

  return {
    from: { name: 'NexCinema', address: organizer },
    to: attendee,
    messageId: `<${calendarUid(`${event.id}.${method.toLowerCase()}`, organizer)}>`,
    subject,
    text,
    html,
    icalEvent: { method, filename: 'NexCinema.ics', content },
  } satisfies SendMailOptions;
}
