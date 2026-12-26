import nodemailer from 'nodemailer';
import { buildTicketMail, type TicketEvent } from '../../src/modules/booking/calendar/calendarEvent';
import { calendarSettings, isMailbox } from '../../src/modules/booking/calendar/calendarMail';
import { combineShowtimeDateTime } from '../../src/utils/showtimeDateTime';

const event: TicketEvent = {
  id: '26ed08ec-dc8a-4c39-b8d6-74ec27cc7c52',
  attendee: 'khach+rap@example.test',
  organizer: 'cinema@example.test',
  method: 'REQUEST',
  issuedAt: new Date('2026-12-26T08:12:34.521Z'),
  start: combineShowtimeDateTime(new Date('2027-01-01'), new Date('1970-01-01T23:30:00Z')),
  minutes: 140,
  title: 'Bầu trời, mưa; và nắng',
  room: 'Phòng 02',
  seats: ['E1', 'E3–E4'],
};
const unfold = (s: string) => s.replace(/\r\n /g, '');

describe('booking calendar invitation', () => {
  it('formats Vietnam showtimes as UTC, including a movie ending the following local day', () => {
    const mail = buildTicketMail(event);
    expect(mail.to).toBe(event.attendee);
    expect(mail.from.address).toBe(event.organizer);
    expect(mail.text).toContain('23:30 01/01/2027 (giờ Việt Nam)');
    expect(mail.html).toContain('23:30 01/01/2027 – 01:50 02/01/2027');
    expect(mail.html).toContain('<meta charset="utf-8">');
    expect(mail.text).toContain('Phòng 02 · Ghế E1, E3–E4');
    expect(mail.text).toContain('“Có” (Yes)');
    const content = unfold(mail.icalEvent.content);
    expect(content).toContain('DTSTAMP:20261226T081234Z\r\n');
    expect(content).toContain('DTSTART:20270101T163000Z\r\nDTEND:20270101T185000Z\r\n');
    expect(content).toContain('METHOD:REQUEST\r\n');
    expect(content).toContain('SEQUENCE:0\r\nSTATUS:CONFIRMED\r\nCLASS:PRIVATE');
    expect(content).toContain('SUMMARY:NexCinema · Bầu trời\\, mưa\\; và nắng');
    expect(content).toContain('ORGANIZER;CN=NexCinema:mailto:cinema@example.test');
    expect(content).toContain('ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:khach+rap@example.test');
    expect(content).toContain('DESCRIPTION:Ghế E1\\, E3–E4\\n');
    expect(content).toMatch(/END:VEVENT\r\nEND:VCALENDAR\r\n$/);
  });

  it('escapes rich movie data, folds octets without splitting code points and prevents extra fields', () => {
    const title = '<script> & ' + 'Đêm 🎬'.repeat(30) + '\\\r\nATTENDEE:mailto:other@example.test';
    const mail = buildTicketMail({ ...event, title, room: 'P1\r\nEND:VEVENT\r\nBEGIN:VEVENT' });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt; &amp;');
    expect(mail.subject).not.toMatch(/[\r\n]/);
    for (const line of mail.icalEvent.content.split('\r\n')) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    }
    const content = unfold(mail.icalEvent.content);
    expect(content).toContain('Đêm 🎬'.repeat(30) + '\\\\ ATTENDEE');
    expect(content.match(/^ATTENDEE/gm)).toHaveLength(1);
    expect(content.match(/^BEGIN:VEVENT/gm)).toHaveLength(1);
  });

  it('withdraws the same event with a new sequence, message id and no RSVP prompt', () => {
    const invite = buildTicketMail(event);
    const cancel = buildTicketMail({ ...event, method: 'CANCEL' });
    for (const mail of [invite, cancel]) {
      expect(unfold(mail.icalEvent.content)).toContain(`UID:${event.id}@example.test\r\n`);
    }
    expect(cancel.icalEvent.content).toContain('SEQUENCE:1\r\nSTATUS:CANCELLED');
    expect(cancel.icalEvent.content).not.toContain('RSVP=TRUE');
    expect(cancel.text).not.toContain('Yes');
    expect(cancel.messageId).not.toEqual(invite.messageId);
    expect(buildTicketMail(event).messageId).toEqual(invite.messageId);
  });

  it.each(['REQUEST', 'CANCEL'] as const)('serializes %s with matching calendar MIME and .ics attachment', async (method) => {
    const message = buildTicketMail({ ...event, method });
    const capture = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
    const sent = await capture.sendMail(message);
    const raw = sent.message.toString();
    expect(sent.envelope.to).toEqual([event.attendee]);
    expect(raw).toContain(`Content-Type: text/calendar; charset=utf-8; method=${method}`);
    expect(raw).toContain('Content-Disposition: attachment; filename=NexCinema.ics');
    expect(raw).toContain('Content-Type: text/plain; charset=utf-8');
    expect(raw).toContain('Content-Type: text/html; charset=utf-8');
    expect(message.icalEvent.content).toContain(`METHOD:${method}\r\n`);
  });
});

describe('calendar email configuration', () => {
  const settings = {
    SMTP_HOST: 'smtp.example.test', SMTP_PORT: undefined, SMTP_SECURE: false,
    SMTP_USER: 'username', SMTP_PASS: 'test', SMTP_FROM: 'NexCinema <cinema@example.test>',
    BOOKING_CALENDAR_EMAIL_ENABLED: true,
  };

  it('requires a single organizer and encrypted delivery', () => {
    expect(calendarSettings(settings)).toMatchObject({
      organizer: 'cinema@example.test', smtp: { port: 587, secure: false, requireTLS: true },
    });
    expect(calendarSettings({ ...settings, SMTP_SECURE: true })?.smtp).toMatchObject({
      port: 465, secure: true,
    });
    expect(calendarSettings({ ...settings, SMTP_PASS: '' })).toBeNull();
    expect(calendarSettings({ ...settings, BOOKING_CALENDAR_EMAIL_ENABLED: false })).toBeNull();
    expect(calendarSettings({ ...settings, SMTP_FROM: 'a@example.test,b@example.test' })).toBeNull();
    expect(calendarSettings({ ...settings, SMTP_FROM: 'a@example.test\r\nBcc: b@example.test' })).toBeNull();
    expect(calendarSettings({ ...settings, SMTP_PORT: 123456 })).toBeNull();
  });

  it.each(['', 'a@example.test,b@example.test', 'foo?bcc=bad@example.test', 'a@example.test\r\n', 'Name <a@example.test>'])(
    'rejects unsafe or non-mailbox account value %p',
    (address) => expect(isMailbox(address)).toBe(false),
  );
});
