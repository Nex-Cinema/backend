import { type TicketShow } from '../../showtime';
import { type Preferences } from './contract';
import type { createSearch, Offer } from './search';

export type Alternative = { label: string; detail?: string; preferences: Preferences };

const money = (value: number) => `${value.toLocaleString('vi-VN')} ₫`;
const summary = (offer: Offer) => [
  offer.movie.title, `${offer.time} ngày ${offer.date.slice(5).split('-').reverse().join('/')}`, money(offer.total),
].join(' · ');

// Only the customer can adopt a new constraint. No seat suggestion from a
// relaxed search is presented as a valid result for the original request.
export const findAlternatives = async (
  p: Preferences, shows: TicketShow[], search: ReturnType<typeof createSearch>, matching: number,
) => {
  const options: Alternative[] = [];
  const tryChange = async (remove: (keyof Preferences)[], label: string) => {
    if (options.length >= 2 || !remove.some(key => p[key] !== undefined)) return;
    const next = { ...p };
    remove.forEach(key => delete next[key]);
    const { offers: [offer] } = await search(shows, next, 1);
    if (offer) options.push({ label, detail: summary(offer), preferences: next });
  };

  if (matching && p.maxTotal) {
    const next: Preferences = { ...p, sort: 'price' };
    delete next.maxTotal;
    delete next.perPerson;
    delete next.strictBudget;
    const { offers: [offer] } = await search(shows, next, 1);
    if (offer && offer.total <= 100_000_000) {
      next.maxTotal = offer.total;
      options.push({ label: `Cho phép tổng đến ${money(offer.total)}`, detail: summary(offer), preferences: next });
    }
  }
  if (matching) await tryChange(['row', 'places'], 'Thử vị trí khác');
  if (p.seat && matching) await tryChange(['seat'], 'Tìm cả loại ghế khác');
  if (p.showtimeId) await tryChange(['showtimeId'], 'Tìm suất khác');
  if (p.format && !p.showtimeId) await tryChange(['format'], `Tìm cả định dạng khác ngoài ${p.format}`);
  if (!p.showtimeId) {
    await tryChange(['after', 'before', 'strictAfter'], 'Thử khung giờ khác');
    await tryChange(['date', 'weekend'], 'Thử ngày khác');
    await tryChange(['duration'], 'Bỏ giới hạn thời lượng');
    await tryChange(['shortlist'], 'Tìm cả phim chưa lưu');
  }
  return options;
};
