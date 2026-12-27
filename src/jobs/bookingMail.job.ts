import { env } from '../config/env';
import { createBookingMailer, processBookingCalendarMail, processBookingReceiptMail } from '../modules/booking';

const jobs = new Set<() => Promise<void>>();

// The two queues progress independently, including when one SMTP connection stalls.
function schedule(label: string, deliver: () => Promise<void>): void {
  let active: Promise<void> | undefined;
  const run = () => {
    if (active) return;
    active = deliver()
      .catch(() => console.error('[Mail] Unable to process queue', label))
      .finally(() => { active = undefined; });
  };
  const interval = setInterval(run, 5_000);
  jobs.add(async () => {
    clearInterval(interval);
    await active;
  });
  run();
}

export function startBookingMailJob(): void {
  if (jobs.size) return;
  const mailer = createBookingMailer();
  if (!mailer) return;
  if (env.BOOKING_RECEIPT_EMAIL_ENABLED) schedule('receipt', () => processBookingReceiptMail(mailer));
  if (env.BOOKING_CALENDAR_EMAIL_ENABLED) schedule('calendar', () => processBookingCalendarMail(mailer));
}

export async function stopBookingMailJob(): Promise<void> {
  await Promise.all([...jobs].map((stop) => stop()));
  jobs.clear();
}
