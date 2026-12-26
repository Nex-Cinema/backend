import { createCalendarMailer, processBookingCalendarMail } from '../modules/booking';

let interval: NodeJS.Timeout | undefined;
let active: Promise<void> | undefined;

export function startBookingCalendarMailJob(): void {
  if (interval) return;
  const mailer = createCalendarMailer();
  if (!mailer) return;

  const run = () => {
    if (active) return;
    active = processBookingCalendarMail(mailer)
      .catch(() => console.error('[Calendar] Unable to check pending mail'))
      .finally(() => { active = undefined; });
  };
  interval = setInterval(run, 5_000);
  run();
}

export async function stopBookingCalendarMailJob(): Promise<void> {
  clearInterval(interval);
  interval = undefined;
  await active;
}
