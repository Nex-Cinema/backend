export { default as reservationRouter } from './reservation/datve.routes';
export { createCounterSale } from './counter-sale/counterSale.service';
export type { CounterSaleInput } from './counter-sale/counterSale.service';
export { default as historyRouter } from './history/lichsu.routes';
export { ensureDemoBookingData } from './reservation/demoData.service';
import { findBookingForCustomer } from './reservation/datve.repository';

export const bookingQueries = {
  findBookingForCustomer,
};

export type {
  ConfirmBookingResult,
  IBookingDomainService,
} from './bookingDomain.types';
export { bookingDomainService, emitSeatStatusChanged } from './bookingDomain.service';

export { default as assistantRouter } from './assistant/routes';
export { createCalendarMailer } from './calendar/calendarMail';
export { processBookingCalendarMail } from './calendar/calendarDelivery';
