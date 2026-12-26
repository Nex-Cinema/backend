import nodemailer, { type SendMailOptions } from 'nodemailer';
import addressparser from 'nodemailer/lib/addressparser';
import { z } from 'zod';
import { env } from '../../../config/env';

// One bare mailbox only. A mailto URI must not carry extra headers or recipients.
const mailbox = z.string().max(255).email().regex(/^[a-z0-9._+'-]+@[a-z0-9.-]+$/i);

export const isMailbox = (value: unknown): value is string => mailbox.safeParse(value).success;

type Settings = Pick<typeof env, 'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_SECURE' |
  'SMTP_USER' | 'SMTP_PASS' | 'SMTP_FROM' | 'BOOKING_CALENDAR_EMAIL_ENABLED'>;

export function calendarSettings(settings: Settings = env) {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM } = settings;
  if (!settings.BOOKING_CALENDAR_EMAIL_ENABLED || !SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  const port = SMTP_PORT ?? (SMTP_SECURE ? 465 : 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || /[\r\n]/.test(SMTP_FROM)) return null;
  const addresses = addressparser(SMTP_FROM, { flatten: true });
  if (addresses.length !== 1 || !isMailbox(addresses[0].address)) return null;
  return {
    organizer: addresses[0].address,
    smtp: {
      host: SMTP_HOST,
      port,
      secure: SMTP_SECURE,
      requireTLS: !SMTP_SECURE,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    },
  };
}

export interface CalendarMailer {
  organizer: string;
  send: (mail: SendMailOptions) => Promise<unknown>;
}

export function createCalendarMailer(): CalendarMailer | null {
  const settings = calendarSettings();
  if (!settings) return null;
  const transport = nodemailer.createTransport(settings.smtp);
  return {
    organizer: settings.organizer,
    send: (mail) => transport.sendMail(mail),
  };
}
