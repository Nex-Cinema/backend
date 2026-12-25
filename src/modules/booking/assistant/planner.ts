import { upcomingShows } from '../../showtime';
import { ticketTitles, ticketDescription } from '../../catalog';
import { clockAtCinema, normalize, shiftDay, type PlanInput } from './contract';
import { interpret } from './interpret';
import { similarTitles } from './movies';
import { createSearch, type Offer } from './search';
import { findAlternatives, type Alternative } from './alternatives';

export { meetsCriteria } from './search';

const price = (total: number) => total % 1000 ? `${total} đồng` : `${total / 1000} nghìn đồng`;

const whenShowing = (offer: Offer, today: string) => {
  const day = offer.date === today ? 'hôm nay' : offer.date === shiftDay(today, 1)
    ? 'ngày mai' : `ngày ${Number(offer.date.slice(8))} tháng ${Number(offer.date.slice(5, 7))}`;
  const [hour, minute] = offer.time.split(':').map(Number);
  return `${hour} giờ${minute ? ` ${minute}` : ''} ${day}`;
};

export const compare = (offers: Offer[], today: string) => {
  if (offers.length === 1) return `Chỉ còn một suất phù hợp. ${offers[0].movie.title} lúc ${whenShowing(offers[0], today)}, tổng ${price(offers[0].total)}.`;
  const low = offers.reduce((best, offer) => offer.total < best.total ? offer : best);
  const high = Math.max(...offers.map(offer => offer.total));
  const earliest = offers.reduce((best, offer) =>
    offer.date + offer.time < best.date + best.time ? offer : best);
  const tied = offers.filter(offer => offer.total === low.total).length;
  if (tied > 1 && high !== low.total) return `Có ${tied} suất cùng mức thấp nhất là ${price(low.total)}. Suất sớm nhất là ${earliest.movie.title} lúc ${whenShowing(earliest, today)}, tổng ${price(earliest.total)}.`;
  const cost = high === low.total
    ? `Cả ${offers.length} suất đều có tổng giá ${price(low.total)}.`
    : `Trong ${offers.length} lựa chọn, ${low.movie.title} lúc ${whenShowing(low, today)} rẻ nhất, tổng ${price(low.total)}. Chênh lệch tối đa ${price(high - low.total)}.`;
  return high !== low.total && low === earliest ? `${cost} Đây cũng là suất sớm nhất.`
    : `${cost} Suất sớm nhất là ${earliest.movie.title} lúc ${whenShowing(earliest, today)}.`;
};

const describe = (offer: Offer, today: string, people: number) => {
  const together = people === 1 ? 'một chỗ' : offer.seats.length === 1 ? 'một ghế đôi' : `${people} chỗ liền nhau`;
  return `${offer.movie.title} lúc ${whenShowing(offer, today)} còn ${together}, tổng cộng ${price(offer.total)}.`;
};

// The offline planner is not a conversational model. Never turn a social
// utterance, a pause or a microphone check into a new seat search.
export const nonTicketTurn = (input: PlanInput) => {
  if (!input.message) return;
  const line = normalize(input.message).replace(/^(?:nex(?: ai)? oi |ban oi )/, '')
    .replace(/(?: (?:di|nhe|nha|a|vay|the|ban|ban oi|nex(?: ai)?|oi|do))+$/, '');
  const reply = (message: string, waiting = false) =>
    ({ message, waiting, replyOnly: true as const, preferences: input.preferences, offers: [] as Offer[] });
  // Test each word once. A long hesitation must not block the next turn.
  const words = line.split(' ');
  if (!line || words.every(word => /^(?:u+m*|o+|uh|a|de|doi|cho|minh|toi|ti|nua|mot|luc|phut|chut|lat|xiu|dang|suy|nghi|khoan|da|voi|tu)$/.test(word))) {
    return reply('', true);
  }
  const greeting = line.replace(/^(?:(?:chao|xin chao|hi+|he+llo+|ha+llo+|he lo|ha lo|alo+|a lo+|nex(?: ai)?|ban)(?: |$))+/, '');
  if (!greeting || /^(?:co )?nghe (?:thay |ro |duoc )?(?:(?:minh|toi) (?:noi )?)?(?:ro |duoc )?(?:khong|ko|chua|khong day)$/.test(greeting)) {
    return reply('Mình nghe đây.');
  }
  if (/^(?:cam on(?: nhieu)?|thank you|thanks)$/.test(line)) return reply('Có gì đâu.');
  if (/^(?:tam biet|bye)$/.test(line)) return reply('Hẹn gặp lại bạn nhé.');
  if (/^(?:hay qua|ok|oke|okay)$/.test(line)) return reply('Ừ, được rồi.');
  if (/^(?:ban|cau|may|nex) (?:la ai|ten (?:la )?gi|co phai (?:la )?ai)$/.test(line)) return reply('Mình là Nex AI.');
  if (/^(?:(?:ban|cau) )?(?:lam duoc gi|giup toi|help|co do khong)$/.test(line)) return reply('Mình nghe đây. Bạn cứ hỏi về phim hoặc giờ chiếu nhé.');
  return undefined;
};

export const planVisit = async (input: PlanInput, now = new Date()) => {
  const social = nonTicketTurn(input);
  if (social) return social;
  const { today, time } = clockAtCinema(now);
  const titles = await ticketTitles();
  const { preferences, notice, reviewOnly, question, likeSelection } = interpret(input, titles, today);
  const p = preferences;
  const people = p.people ?? 2;
  const movieTitle = titles.find(movie => movie.id === p.movieId)?.title || null;
  let similarTitle = titles.find(movie => movie.id === p.similarTo)?.title;
  const noResults = (message: string, alternatives: Alternative[] = [], heading = 'Chưa tìm thấy suất phù hợp') =>
    ({ message, preferences, movieTitle, offers: [] as Offer[], semantic: false, similarTitle, alternatives, heading });
  if (notice) return noResults(notice, [], 'Nex cần thêm thông tin');
  if (p.unknownTitle) {
    const next = { ...p };
    delete next.unknownTitle;
    const choices: Alternative[] = similarTitles(p.unknownTitle, titles).map(movie => ({
      label: movie.title, preferences: { ...next, movieId: movie.id },
    }));
    const question = choices.length ? 'Bạn muốn tìm một trong các phim bên dưới?' : 'Bạn muốn xem các phim khác ở rạp không?';
    if (!choices.length) choices.push({ label: 'Xem các phim khác', preferences: next });
    return noResults(`Mình chưa tìm thấy “${p.unknownTitle}” trong danh mục. ${question}`, choices, 'Kiểm tra tên phim');
  }
  if (p.seat === 'double' && people % 2) return noResults(
    'Ghế đôi dành cho hai người. Bạn muốn chọn ghế đơn hay đổi số người?',
    [{ label: 'Chọn ghế thường', preferences: { ...p, seat: 'standard' } }], 'Ghế đôi cần số người chẵn',
  );
  if (p.date && p.date < today) return noResults('Ngày này đã qua. Bạn muốn xem hôm nay hay ngày mai?', [
    { label: 'Hôm nay', preferences: { ...p, date: today } },
    { label: 'Ngày mai', preferences: { ...p, date: shiftDay(today, 1) } },
  ]);
  const end = shiftDay(today, 29);
  const load = async (from: string, through: string) => (await upcomingShows(from, through))
    .filter(show => show.date > today || (show.date === today && show.time > time));
  const shows = await load(p.date || today, p.date || end);
  const focus = input.focus || input.choices[0];
  const previous = shows.find(show => show.id === focus);
  const words = normalize(input.message);
  if (previous && /phim khac|another movie/.test(words)) p.excludeMovieId = previous.movie.id;
  if (previous && /som hon|muon hon|tre hon|earlier|later/.test(words)) {
    delete p.showtimeId;
    p.date = previous.date;
    delete p.weekend;
    if (p.sort === 'early') {
      p.before = previous.minutes;
      if ((p.after || 0) >= previous.minutes) { delete p.after; delete p.strictAfter; }
    } else {
      p.after = previous.minutes;
      p.strictAfter = true;
      if (p.before && p.before <= previous.minutes + 1) delete p.before;
    }
  }
  if (likeSelection) {
    if (!previous) return noResults('Bạn muốn tìm phim giống phim nào? Hãy cho mình biết tên phim nhé.', [], 'Chọn phim làm gợi ý');
    p.similarTo = previous.movie.id;
    similarTitle = previous.movie.title;
  }
  const reference = p.similarTo ? await ticketDescription(p.similarTo) : null;
  if (p.similarTo && !reference) return noResults('Mình không tìm thấy phim này. Bạn thử chọn phim khác nhé.');
  const search = createSearch(now, today, reference);
  const comparing = question === 'compare' && input.choices.length > 0;
  const scope = comparing ? shows.filter(show => input.choices.includes(show.id)) : shows;
  const { offers: results, matching, ranked, semantic } = await search(scope, p);
  if (comparing) {
    // Compare the same shows in their original order, always at newly read prices.
    results.sort((a, b) => input.choices.indexOf(a.showtimeId) - input.choices.indexOf(b.showtimeId));
    if (!results.length) return noResults('Các suất vừa xem không còn phù hợp. Bạn tìm lại để cập nhật giá và ghế trống nhé.');
  }
  if ((p.theme || p.similarTo) && matching && !ranked) {
    return noResults('Mình chưa tìm được phim sát với mô tả. Bạn thử nói tên phim, thể loại hoặc giờ muốn xem nhé.');
  }
  if (!results.length) {
    const forChanges = p.date && !p.showtimeId ? await load(today, end) : shows;
    const alternatives = await findAlternatives(p, forChanges, search, matching);
    const prefix = !matching ? (movieTitle ? `${movieTitle} chưa có suất phù hợp.` : 'Chưa có suất nào khớp với yêu cầu này.')
      : p.maxTotal ? 'Chưa tìm được đủ chỗ trong ngân sách.' : 'Chưa tìm được đủ chỗ liền nhau theo yêu cầu.';
    const tip = alternatives.length ? 'Bạn có thể chọn một thay đổi bên dưới.' : 'Bạn thử đổi ngày, giờ hoặc bỏ bớt điều kiện nhé.';
    return noResults(`${prefix} ${tip}`, alternatives);
  }
  const first = results[0];
  const movie = shows.find(show => show.id === first.showtimeId)!.movie;
  const synopsis = movie.overview?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() || '';
  const facts = [movie.director && `Đạo diễn ${movie.director}`, movie.cast && `Diễn viên ${movie.cast}`].filter(Boolean).join('. ');
  if (question === 'compare') return {
    message: compare(results, today), preferences, movieTitle, similarTitle, offers: results,
    semantic, comparison: results.length > 1,
  };
  const range = first.lowestTotal === first.highestTotal ? price(first.lowestTotal)
    : `từ ${price(first.lowestTotal)} đến ${price(first.highestTotal)}`;
  const answer = question === 'availability'
    ? `Suất ${whenShowing(first, today)} còn ${first.remaining} chỗ trống trong cả phòng. Mình đã tìm được ${people} chỗ cho bạn.`
    : question === 'places' ? `Mình đang gợi ý ${first.seats.map(s => s.label).join(' và ')} ở ${first.room}.`
    : question === 'prices' ? `Suất ${whenShowing(first, today)}, tổng cho ${people} người ${range}. Ghế đang gợi ý có giá ${price(first.total)}.`
    : question === 'story' ? (synopsis || 'Rạp chưa cập nhật tóm tắt cho phim này.')
    : question === 'cast' ? (facts || 'Rạp chưa cập nhật ê-kíp cho phim này.')
    : question === 'duration' ? `Phim dài ${movie.duration} phút, kết thúc lúc ${first.endsAt}${first.nextDay ? ' ngày hôm sau' : ''}.`
    : question === 'why' ? [first.reason || movie.genres, `${movie.duration} phút`, p.maxTotal && `Trong ngân sách ${p.maxTotal.toLocaleString('vi-VN')} đồng`].filter(Boolean).join(' · ') : '';
  const intro = reviewOnly ? 'Mình chưa giữ ghế hay thanh toán. Bạn hãy kiểm tra trên sơ đồ. '
    : similarTitle ? `${first.reason} với ${similarTitle}. `
    : p.shortlist ? 'Trong các phim bạn đã lưu, ' : p.theme ? 'Gợi ý gần với mô tả của bạn. ' : '';
  const response = answer ? `${movie.title}. ${answer.length > 224 ? answer.slice(0, 220).replace(/\s+\S*$/, '') + '…' : answer}` : describe(first, today, people);
  return { message: (answer ? '' : intro) + response, preferences, movieTitle, similarTitle, offers: results, semantic };
};
