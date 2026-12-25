import { z } from 'zod';
import { MAX_SEATS_PER_BOOKING } from '../../../shared/booking.constants';

const minute = z.number().int().min(0).max(1440);
const date = z.string().date();
const id = z.string().uuid();

// Client-held search criteria are untrusted. Recompute all prices and suggested
// seats on every turn. No history, checkout credentials or booking payloads here.
export const preferencesSchema = z.object({
  people: z.number().int().min(1).max(MAX_SEATS_PER_BOOKING),
  unknownTitle: z.string().trim().min(1).max(80),
  movieId: id, showtimeId: id, excludeMovieId: id,
  similarTo: id, shortlist: z.array(id).min(1).max(100),
  date, weekend: z.boolean(),
  after: minute, strictAfter: z.boolean(), before: minute, endBy: minute,
  maxTotal: z.number().int().positive().max(100_000_000),
  strictBudget: z.boolean(),
  perPerson: z.number().int().positive().max(100_000_000),
  duration: z.number().int().min(1).max(600),
  row: z.string().regex(/^[A-Z]{1,2}$/),
  places: z.array(z.string().regex(/^[A-Z]{1,2}[1-9]\d?$/)).min(1).max(MAX_SEATS_PER_BOOKING),
  seat: z.enum(['double', 'vip', 'standard']),
  position: z.enum(['center', 'front', 'back', 'aisle']),
  sort: z.enum(['price', 'early', 'late', 'short']),
  genre: z.string().trim().min(1).max(60),
  format: z.enum(['2D', '3D', 'IMAX', '4DX']),
  family: z.boolean(),
  theme: z.string().trim().min(1).max(320),
}).partial().strict();

export const planSchema = z.object({
  message: z.string().trim().max(320).default(''),
  preferences: preferencesSchema.default({}),
  choices: z.array(id).max(3).default([]),
  focus: id.optional(),
  narrate: z.boolean().default(false),
  period: z.enum(['morning', 'afternoon', 'evening', 'unspecified']).optional(),
}).strict().refine((input) => input.message || Object.keys(input.preferences).length > 0);

export type Preferences = z.infer<typeof preferencesSchema>;
export type PlanInput = z.infer<typeof planSchema>;

export const clockAtCinema = (now: Date) => {
  const value = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now);
  return { today: value.slice(0, 10), time: value.slice(-5) };
};

export const shiftDay = (date: string, days: number): string => {
  const value = new Date(date);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

export { normalize } from '../../../utils/movieTitles';
