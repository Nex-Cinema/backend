import { availableInventory, type TicketShow, type TicketSeat } from '../../showtime';
import type { ticketDescription } from '../../catalog';
import { normalize, shiftDay, type Preferences } from './contract';
import { relevance } from './inference';
import { suggestSeats } from './seats';

const padded = (value: number) => String(value).padStart(2, '0');
const endTime = (minutes: number) => `${padded(Math.floor(minutes / 60) % 24)}:${padded(minutes % 60)}`;

export const meetsCriteria = (show: TicketShow, p: Preferences, today: string) => {
  if (p.movieId && show.movie.id !== p.movieId) return false;
  if (p.similarTo === show.movie.id || (p.shortlist && !p.shortlist.includes(show.movie.id))) return false;
  if (show.movie.id === p.excludeMovieId || (p.showtimeId && show.id !== p.showtimeId)) return false;
  if (p.date && show.date !== p.date) return false;
  if (p.weekend && (show.date > shiftDay(today, 6 - ((new Date(today).getUTCDay() + 6) % 7))
    || ![0, 6].includes(new Date(show.date).getUTCDay()))) return false;
  if (p.after !== undefined && show.minutes < p.after + Number(Boolean(p.strictAfter))) return false;
  if (p.before !== undefined && show.minutes >= p.before) return false;
  if (p.endBy !== undefined && show.minutes + show.movie.duration >= p.endBy) return false;
  if (p.duration && show.movie.duration > p.duration) return false;
  if (p.family && show.movie.rating !== 'P') return false;
  if (p.genre && !normalize(show.movie.genres).includes(normalize(p.genre))) return false;
  return !p.format || show.format.toUpperCase().includes(p.format);
};

const offerFor = (show: TicketShow, seats: TicketSeat[], p: Preferences, now: Date) => {
  const group = suggestSeats(show, seats, p, now);
  if (!group) return null;
  const { id, title, image, duration, rating, genres } = show.movie;
  const end = show.minutes + duration;
  return {
    showtimeId: show.id, movie: { id, title, image, duration, rating, genres },
    room: show.room, format: show.format, date: show.date, time: show.time,
    endsAt: endTime(end), nextDay: end >= 1440, ...group,
  };
};
export type Offer = NonNullable<ReturnType<typeof offerFor>> & { reason?: string };
type Reference = NonNullable<Awaited<ReturnType<typeof ticketDescription>>>;

export const connection = (film: TicketShow['movie'], reference: Reference) => {
  const genres = new Set((reference.genres || '').split(/[,;/]/).map(normalize).filter(Boolean));
  const common = (film.genres || '').split(/[,;/]/).map(value => value.trim()).filter(value => genres.has(normalize(value)));
  const sameDirector = film.director && reference.director && normalize(film.director) === normalize(reference.director);
  const reasons = [
    sameDirector && `đạo diễn ${film.director}`, common.length && `thể loại ${common.slice(0, 2).join(', ')}`,
  ].filter(Boolean);
  return { reason: reasons.length ? `Cùng ${reasons.join(' và ')}` : undefined,
    boost: Math.min(common.length, 2) * 0.18 + (sameDirector ? 0.3 : 0) };
};

const bySchedule = (a: Offer, b: Offer) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time);


// Reuse inventory within one request when diagnosing an empty result. A later
// turn always reads current prices and availability again.
export const createSearch = (now: Date, today: string, reference?: Reference | null) => {
  const cached = new Map<string, TicketSeat[]>();
  return async (shows: TicketShow[], p: Preferences, limit = 3) => {
    const candidates = shows.filter(show => meetsCriteria(show, p, today));
    const query = (p.similarTo && reference?.text) || p.theme;
    const connections = new Map<string, ReturnType<typeof connection>>();
    if (reference && p.similarTo) {
      for (const { movie } of candidates) {
        if (!connections.has(movie.id)) connections.set(movie.id, connection(movie, reference));
      }
    }
    const { scores, semantic } = query ? await relevance(query, candidates)
      : { scores: new Map<string, number>(), semantic: false };
    const score = (id: string) => (scores.get(id) || 0) + (connections.get(id)?.boost || 0);
    const linked = candidates.filter(show => !p.similarTo || connections.get(show.movie.id)?.reason);
    const top = Math.max(0, ...linked.map(show => score(show.movie.id)));
    const ranked = linked.filter(show => !query || score(show.movie.id) >= Math.max(0.23, top - 0.16))
      .sort((a, b) => score(b.movie.id) - score(a.movie.id)
        || (p.sort === 'short' && a.movie.duration - b.movie.duration)
        || (p.sort === 'late' && b.time.localeCompare(a.time)) || 0);
    const diverse = Boolean(query || p.shortlist);
    const offers: Offer[] = [];
    for (let start = 0; start < ranked.length; start += 16) {
      const batch = ranked.slice(start, start + 16);
      const ids = batch.map(s => s.id).filter(id => !cached.has(id));
      if (ids.length) {
        const inventory = await availableInventory(ids, now);
        ids.forEach(id => cached.set(id, []));
        inventory.forEach(unit => cached.get(unit.showtimeId)?.push(unit));
      }
      for (const show of batch) {
        const offer = offerFor(show, cached.get(show.id) || [], p, now);
        if (offer) offers.push({ ...offer, reason: connections.get(show.movie.id)?.reason });
      }
      if (p.sort !== 'price' && offers.length >= limit &&
          (!diverse || new Set(offers.map(item => item.movie.id)).size >= limit)) break;
    }
    if (p.sort === 'price') offers.sort((a, b) => a.total - b.total || bySchedule(a, b));
    const seen = new Set<string>();
    const unique: Offer[] = [], more: Offer[] = [];
    for (const entry of offers) {
      (seen.has(entry.movie.id) ? more : unique).push(entry);
      seen.add(entry.movie.id);
    }
    const result = diverse ? [...unique, ...more] : offers;
    return { offers: result.slice(0, limit), semantic, matching: candidates.length, ranked: ranked.length };
  };
};
