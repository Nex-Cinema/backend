import { readTime } from './time';
import { MAX_SEATS_PER_BOOKING } from '../../../shared/booking.constants';
import { normalize, shiftDay, type PlanInput, type Preferences } from './contract';

import { corrected, declined, differentEdition, findMovie, requestedTitle, similarTitles, subjectWords, type Title } from './movies';
type Interpretation = {
  preferences: Preferences; notice?: string; reviewOnly?: boolean;
  question?: 'story' | 'duration' | 'why' | 'cast' | 'availability' | 'prices' | 'compare' | 'places';
  likeSelection?: boolean;
};

const numbers: Record<string, number> = {
  mot: 1, hai: 2, ba: 3, bon: 4, tu: 4, nam: 5, sau: 6, bay: 7, tam: 8, chin: 9, muoi: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const count = (word: string) => numbers[word] ?? Number(word);
const numeral = '(\\d+|mot|hai|ba|bon|nam|sau|bay|tam|chin|muoi|one|two|three|four|five|six|seven|eight|nine|ten)';

const budgetOf = (text: string): number | undefined => {
  const short = text.match(/\b(\d{1,6})\s*(k|ngan|nghin|trieu|tr|million|thousand)\b/);
  if (short) return Number(short[1]) * (/^(tr|million)/.test(short[2]) ? 1_000_000 : 1000);
  // Require currency unit or explicit budget/price keyword for bare 4-9 digit
  // numbers so film titles or years like "1917", "1999", "3000" aren't budgets.
  const withUnit = text.match(/\b(\d{4,9})\s*(vnd|dong|d)\b/);
  if (withUnit) return Number(withUnit[1]);
  const withKeyword = text.match(/\b(?:duoi|it hon|toi da|ngan sach|tam|khoang|khong qua|gia|under|less than|max|budget|cheap|tien)\s+(?:la\s+|khoang\s+|tam\s+)?(\d{4,9})\b/);
  if (withKeyword && !/^(?:19|20)\d{2}$/.test(withKeyword[1])) return Number(withKeyword[1]);
  const spoken = text.match(/\b(?:(mot|hai|ba|bon|nam|sau|bay|tam|chin) tram )?(?:(hai|ba|bon|nam|sau|bay|tam|chin) muoi )?(?:(mot|hai|ba|bon|tu|nam|sau|bay|tam|chin) )?(nghin|ngan|trieu)\b/);
  if (!spoken) return undefined;
  const value = (numbers[spoken[1]] || 0) * 100 + (numbers[spoken[2]] || 0) * 10 + (numbers[spoken[3]] || 0);
  return value * (spoken[4] === 'trieu' ? 1_000_000 : 1_000) || undefined;
};

const dateOf = (input: string, text: string, today: string) => {
  if (/\b(ngay kia|ngay mot|day after tomorrow)\b/.test(text)) return shiftDay(today, 2);
  if (/\b(mai|tomorrow)\b/.test(text)) return shiftDay(today, 1);
  if (/\b(hom nay|toi nay|chieu nay|sang nay|tonight|today)\b/.test(text)) return today;
  const iso = input.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const spoken = text.match(/\bngay (\d{1,2}) thang (\d{1,2})(?: nam (\d{4}))?\b/);
  const day = spoken || input.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?\b/);
  if (day) {
    const suffix = `${day[2].padStart(2, '0')}-${day[1].padStart(2, '0')}`;
    const year = day[3] || String(Number(today.slice(0, 4)) + Number(suffix < today.slice(5)));
    return `${year}-${suffix}`;
  }
  const weekday = text.match(/\b(?:thu (hai|ba|tu|nam|sau|bay|[2-7])|chu nhat|cn)\b/)
    || text.match(/(?<!\b(?:ghe|hang|cho|vi tri|seat|seats)\s)\b(t[2-7])\b(?!\s+t[2-7]\b)/);
  if (!weekday) return undefined;
  const token = weekday[1];
  const target = !token || token === 'cn' ? 0 : token.startsWith('t') && token.length === 2 ? Number(token[1]) - 1 : count(token) - 1;
  const delta = (target + 7 - new Date(today).getUTCDay()) % 7;
  const weekDay = (new Date(today).getUTCDay() + 6) % 7;
  return shiftDay(today, delta + (text.includes('tuan sau') && weekDay + delta < 7 ? 7 : 0));
};

const genres: Array<[RegExp, string]> = [
  [/\b(hoat hinh|animation|animated|anime)\b/, 'Hoạt hình'],
  [/\b(hanh dong|action)\b/, 'Hành động'],
  [/\b(vien tuong|sci fi|science fiction)\b/, 'Viễn tưởng'],
  [/\b(kinh di|horror)\b/, 'Kinh dị'],
  [/\b(tam ly|drama)\b/, 'Tâm lý'],
  [/\b(giat gan|thriller)\b/, 'Giật gân'],
  [/\b(lang man|tinh cam|romance)\b/, 'Tình cảm'],
  [/\b(phieu luu|adventure)\b/, 'Phiêu lưu'],
  [/\b(comedy|hai huoc|phim hai(?! (ve|nguoi|ghe)))\b/, 'Hài'],
  [/\b(bi an|mystery)\b/, 'Bí ẩn'],
  [/\b(toi pham|crime)\b/, 'Tội phạm'],
  [/\b(lich su|history|historical)\b/, 'Lịch sử'],
  [/\b(chien tranh|war)\b/, 'Chiến tranh'],
  [/\b(am nhac|musical|music)\b/, 'Âm nhạc'],
  [/\b(the loai gia dinh|phim gia dinh|family)\b/, 'Gia đình'],
];

export const readGenre = (words: string) => {
  const mentions = genres.flatMap(([pattern, genre]) => [...words.matchAll(new RegExp(pattern, 'g'))]
    .map(match => ({ genre, start: match.index, before: words.slice(0, match.index), after: words.slice(match.index + match[0].length).trim() })))
    .sort((a, b) => b.start - a.start);
  const positive = mentions.find(hit => !declined(hit.before));
  return { positive, refused: mentions.some(hit => declined(hit.before)) };
};

// Only convert explicit, bounded criteria to hard constraints. A story/mood
// request becomes a soft semantic search and never overrides show or seat data.
export const interpret = (input: PlanInput, titles: Title[], today: string): Interpretation => {
  const raw = input.message.toLowerCase().replace(/(\d)[., ](?=\d{3}\b)/g, '$1')
    .replace(/(\d{1,2}):(\d\d)/g, '$1h$2');
  const text = normalize(raw);
  const reset = /\b(lam lai|bat dau lai|tim lai tu dau|xoa bo loc|reset|start over)\b/.test(text);
  const p: Preferences = reset ? {} : { ...input.preferences };
  const notice = (message: string) => ({ preferences: input.preferences, notice: message });
  if (/\b(huy ve|hoan tien|huy dat ve|cancel my|refund)\b/.test(text)) {
    return notice('Bạn có thể kiểm tra điều kiện hủy hoặc hoàn tiền trong mục Vé của tôi. Mình chỉ hỗ trợ tìm phim và chọn ghế.');
  }
  const ordinal = text.match(/\b(?:suat|lua chon|phuong an|goi y|option|so) (?:thu |so )?(nhat|dau tien|hai|ba|[123])\b/);
  if (ordinal && input.choices.length) {
    const index = ['nhat', 'dau tien'].includes(ordinal[1]) ? 1 : count(ordinal[1]);
    const selected = input.choices[index - 1];
    if (!selected) return notice('Bạn chọn một trong các suất đang hiện trên màn hình nhé.');
    p.showtimeId = selected;
  }
  const words = subjectWords(raw);
  const { selected, rejected } = findMovie(words, titles);
  const { positive, refused } = readGenre(words);
  const genre = positive?.genre;
  const switchGenre = positive && selected && positive.start > selected.end && corrected(positive.before);
  const matched = switchGenre ? undefined : selected?.movie;
  const edition = matched && differentEdition(input.message, matched);
  const movie = edition ? undefined : matched;
  const similar = /\b(phim tuong tu|tuong tu phim|phim giong|giong phim|giong nhu|phim nhu|more like|similar to|movies? like)\b/.test(text);
  // The 3 in “Dune 3 ghế đôi” belongs to the film. Exclude only the
  // matched title from quantity parsing and preserve explicit counts outside it.
  const quantities = selected ? words.slice(0, selected.start) + 'phim' + words.slice(selected.end) : text;
  const couples = quantities.match(new RegExp(`\\b${numeral} (?:ghe doi|sweetbox|couple seats?)\\b`));
  const party = quantities.match(new RegExp(`\\b${numeral} (?:ve|ghe|nguoi|ban|khach|tickets?|people|seats?|adults?)\\b`))
    || quantities.match(new RegExp(`\\b(?:nhom|nhom co|nhom gom|gia dinh|for) ${numeral}\\b`));
  if (party) {
    const size = count(party[1]) * (couples && couples.index === party.index ? 2 : 1);
    if (size < 1 || size > MAX_SEATS_PER_BOOKING) return notice(`Bạn cần từ 1 đến ${MAX_SEATS_PER_BOOKING} chỗ cho mỗi lượt tìm. Hãy chia nhóm lớn thành các lượt nhỏ hơn.`);
    p.people = size;
  } else if (/\b(cap doi|hen ho|hai dua|hai minh|date night|couple)\b/.test(text)) p.people = 2;
  else if (/\b(mot minh|di le|solo)\b/.test(text)) p.people = 1;
  if (couples && !party) {
    const size = count(couples[1]) * 2;
    if (size < 2 || size > MAX_SEATS_PER_BOOKING) return notice('Bạn chọn từ 1 đến 4 ghế đôi cho mỗi lượt tìm nhé.');
    p.people = size;
  }
  const groups = [...quantities.matchAll(new RegExp(`\\b${numeral} (nguoi lon|tre em|tre nho|be|adults?|children|child|kids?)\\b`, 'g'))];
  if (groups.length) {
    const total = groups.reduce((sum, group) => sum + count(group[1]), 0);
    if (total < 1 || total > MAX_SEATS_PER_BOOKING) return notice(`Mỗi lượt tìm tối đa ${MAX_SEATS_PER_BOOKING} người.`);
    if (party && /\b(ve|tickets?)\b/.test(party[0])) {
      if (groups.length > 1 && total !== p.people) return notice('Số vé và số người chưa khớp. Bạn cho mình biết tổng số người nhé.');
    } else p.people = total;
  }

  const rawPlaces = [...raw.matchAll(/(?<![\p{L}\d])([a-z]{2}(?=\d)|[a-z])\s*([1-9]\d?)(?![\p{L}\d])/gu)];
  const seatContextBefore = (index: number) =>
    /(?:\b(?:ghe|cho|vi tri|hang|seat|seats|doi|vip|thuong|standard|double|couple)\b|(?:[a-z]{1,2}\d{1,2})\s*[,–\-/&va]*)\s*$/u
      .test(normalize(raw.slice(0, index)));
  const nonSeatContextBefore = (index: number) =>
    /\b(?:nhan|do tuoi|gioi han|tuoi|quan|phan|tap|mua|season|part|chapter|phong)\s*$/u
      .test(normalize(raw.slice(0, index)));
  const nonSeatCode = (label: string) =>
    /^(?:C13|C16|C18|T13|T16|T18|K13|P\d|T[2-7]|Q[1-9]|Q1[0-2]|F1|V[1-9]|M3|U\d{1,2}|H\d{1,2})$/.test(label);
  const places = [...new Set(rawPlaces
    .filter((match) => {
      const label = match[1].toUpperCase() + match[2];
      const idx = match.index ?? 0;
      const hasSeatCue = seatContextBefore(idx);
      if (nonSeatContextBefore(idx)) return false;
      if (nonSeatCode(label) && !hasSeatCue) return false;
      // Avoid grabbing "T7" in "tối t7" even if preceded by generic text, unless paired with another seat label.
      if (/^T[2-7]$/.test(label) && !/(?:\b(?:ghe|cho|vi tri|hang|seat|seats)\s*$)/u.test(normalize(raw.slice(0, idx)))) {
        const paired = rawPlaces.some((other) => other !== match && Math.abs((other.index ?? 0) - idx) <= 8);
        if (!paired) return false;
      }
      return true;
    })
    .map(([, letter, n]) => letter.toUpperCase() + n))];
  const row = text.match(/\b(?:hang|day ghe|row) ([a-z]{1,2})\b/)?.[1]?.toUpperCase();
  if (places.length > MAX_SEATS_PER_BOOKING) return notice(`Bạn chọn tối đa ${MAX_SEATS_PER_BOOKING} chỗ nhé.`);
  if (places.length) {
    p.places = places;
    delete p.row;
    delete p.position;
    if (!party && !couples && !groups.length) {
      if (places.length > 1) p.people = places.length;
      else p.people ??= text.includes('ghe doi') ? 2 : 1;
    }
  } else if (row) {
    p.row = row;
    delete p.places;
    delete p.position;
  } else if (/\b(bo vi tri|vi tri khac|hang khac|ghe nao cung duoc|giua|trung tam|hang dau|hang cuoi|loi di)\b/.test(text)) {
    delete p.row;
    delete p.places;
  }
  const budget = budgetOf(text);
  if (budget !== undefined) {
    if (/\b(moi (nguoi|ve)|per (person|ticket))\b/.test(text) || /\/\s*(người|vé)/i.test(raw)) p.perPerson = budget;
    else delete p.perPerson;
    const value = budget * (p.perPerson ? p.people ?? 2 : 1);
    if (value < 1 || value > 100_000_000) return notice('Bạn nhập lại ngân sách bằng đồng Việt Nam nhé.');
    p.maxTotal = value;
    p.strictBudget = /\b(duoi|it hon|under|less than)\b/.test(text);
  }
  if (/\b(bo ngan sach|khong gioi han gia|khong gioi han ngan sach|any price)\b/.test(text)) {
    delete p.maxTotal;
    delete p.perPerson;
    delete p.strictBudget;
  }
  if (p.perPerson) {
    const total = p.perPerson * (p.people ?? 2);
    if (total > 100_000_000) return notice('Bạn nhập lại ngân sách bằng đồng Việt Nam nhé.');
    p.maxTotal = total;
  }
  const day = dateOf(raw, ordinal ? text.replace(ordinal[0], '') : text, today);
  if (day) {
    if (!Number.isFinite(Date.parse(day)) || shiftDay(day, 0) !== day) return notice('Ngày này chưa hợp lệ. Bạn thử nhập ngày/tháng nhé.');
    p.date = day;
    delete p.weekend;
    delete p.showtimeId;
  } else if (/\b(cuoi tuan|weekend)\b/.test(text)) {
    p.weekend = true;
    delete p.date;
    delete p.showtimeId;
  }
  if (/\b(moi ngay|ngay nao cung duoc|bo ngay|any day)\b/.test(text)) {
    delete p.weekend;
    delete p.date;
    delete p.showtimeId;
  }
  const part = input.period;
  const period = part === 'evening' ? 'buổi tối' : part === 'morning' ? 'buổi sáng' : part === 'afternoon' ? 'buổi chiều' : '';
  const reading = readTime(raw + (period ? ' ' + period : ''), p);
  if (reading === 'invalid') return notice('Bạn kiểm tra lại giờ nhé. Ví dụ, từ 18h đến 21h.');
  if (period && reading === 'set') {
    const from = part === 'evening' ? 1080 : part === 'afternoon' ? 720 : 0;
    const through = part === 'morning' ? 720 : part === 'afternoon' ? 1080 : 1440;
    if ((p.after ?? 0) < from) { p.after = from; delete p.strictAfter; }
    if ((p.before ?? 1440) > through) p.before = through;
    if ((p.after ?? 0) + Number(Boolean(p.strictAfter)) >= (p.before ?? 1440)) {
      return notice('Mình nghe giờ và buổi xem chưa khớp. Bạn nhắc lại giúp mình giờ muốn xem nhé?');
    }
  }
  const hasTime = reading === 'set';
  if (hasTime) delete p.showtimeId;
  if (/\b(moi gio|gio nao cung duoc|bo gio|any time)\b/.test(text)) {
    delete p.after;
    delete p.strictAfter;
    delete p.before;
    delete p.endBy;
    delete p.showtimeId;
  }
  if (/\b(ghe doi|sweetbox|sweet box|loveseat|double seat|couple seat|doi sang ke doi)\b/.test(text)) {
    p.seat = 'double';
    if (!party) p.people ??= 2;
  } else if (/\b(vip|v i p)\b/.test(text)) p.seat = 'vip';
  else if (/\b(ghe thuong|standard|regular seats?)\b/.test(text)) p.seat = 'standard';
  else if (/\b(moi loai ghe|bat ky loai ghe|ghe nao cung duoc|any seat)\b/.test(text)) delete p.seat;

  if (/\b(loi di|aisle|sat le)\b/.test(text)) p.position = 'aisle';
  else if (/\b(hang cuoi|hang sau|phia sau|cuoi rap|xa man hinh|back row|rear)\b/.test(text)) p.position = 'back';
  else if (/\b(hang dau|phia truoc|gan man hinh|front)\b/.test(text)) p.position = 'front';
  else if (/\b(giua|trung tam|center|middle|centre)\b/.test(text)) p.position = 'center';

  const format = text.match(/\b(imax|2d|3d|4dx)\b/);
  if (format) p.format = format[1].toUpperCase() as Preferences['format'];
  const shortFilm = text.match(/\b(duoi|toi da|under) (\d{1,3}|mot|hai|ba|bon|one|two|three|four) (phut|minutes|min|tieng|hours?)\b/);
  if (shortFilm) {
    const duration = count(shortFilm[2]) * (/tieng|hour/.test(shortFilm[3]) ? 60 : 1) - Number(shortFilm[1] !== 'toi da');
    if (duration < 1 || duration > 600) return notice('Bạn thử nhập thời lượng từ 1 đến 600 phút nhé.');
    p.duration = duration;
  }
  if (/\b(re nhat|re hon|tiet kiem|gia re|cheap|cheapest|cheaper|economical)\b/.test(text)) p.sort = 'price';
  else if (/\b(som nhat|som hon|gan nhat|earlier|earliest|soonest)\b/.test(text)) p.sort = 'early';
  else if (/\b(muon nhat|muon hon|tre hon|tre nhat|latest|later)\b/.test(text)) p.sort = 'late';
  else if (/\b(ngan nhat|ngan gon|phim ngan|shortest)\b/.test(text)) p.sort = 'short';

  const family = groups.some(group => /^(tre|be|kid|child)/.test(group[2])) || /\b(cho (ca )?gia dinh|tre em|tre nho|con nho|cho be|thieu nhi|(?:con|be) (?:nha toi |minh )?\d{1,2} tuoi|ca nha|kids?|children|child)\b/.test(text);
  if (/\b(bo gioi han tuoi|khong can phim gia dinh)\b/.test(text)) delete p.family;
  else if (family) p.family = true;
  if (/\b(phim khac|doi phim|tat ca phim|moi phim|any movie|another movie)\b/.test(text)) {
    delete p.movieId;
    delete p.unknownTitle;
    delete p.similarTo;
    delete p.showtimeId;
    delete p.genre;
    delete p.theme;
    delete p.excludeMovieId;
  }
  if (/\b(bo danh sach|tat ca phim|ca phim chua luu|any movie)\b/.test(text)) delete p.shortlist;
  if ((rejected || refused) && !movie && !genre && !edition) {
    // A refusal by itself is not authorization to silently pick another film.
    delete p.movieId;
    delete p.similarTo;
    delete p.unknownTitle;
    delete p.genre;
    delete p.theme;
    delete p.showtimeId;
    if (rejected) p.excludeMovieId = rejected.id;
    return { preferences: p, notice: 'Bạn muốn xem phim hay thể loại nào?' };
  }
  if (similar && !rejected && !switchGenre) {
    const anchor = movie?.id || p.movieId;
    if (anchor) p.similarTo = anchor;
    else delete p.similarTo;
    delete p.movieId;
    delete p.unknownTitle;
    delete p.showtimeId;
    delete p.excludeMovieId;
    delete p.genre;
    delete p.theme;
  } else if (movie) {
    delete p.similarTo;
    if (!p.shortlist?.includes(movie.id)) delete p.shortlist;
    if (movie.id !== p.movieId && !ordinal) delete p.showtimeId;
    p.movieId = movie.id;
    delete p.unknownTitle;
    delete p.genre;
    delete p.theme;
    delete p.excludeMovieId;
  } else if (genre) {
    p.genre = genre;
    // Explicit seat labels belong to one room. Keep general preferences
    // such as a central block and any location stated in the new request.
    if (!row && !places.length) {
      delete p.row;
      delete p.places;
    }
    if (rejected) p.excludeMovieId = rejected.id;
    delete p.similarTo;
    delete p.unknownTitle;
    delete p.movieId;
    delete p.showtimeId;
    delete p.theme;
  }
  const question = /\b(so sanh|khac nhau the nao|compare|comparison|which is cheaper)\b/.test(text) ? 'compare'
    : /\b(con (lai )?(may|bao nhieu) (ghe|cho|ve)|ghe trong con|how many (seats|tickets)|availability)\b/.test(text) ? 'availability'
    : /\b(gia ve|gia ghe|bao nhieu tien|gia bao nhieu|may tien|bao nhieu(?: vay| the| nhi| a)?$|tong cong|het may|how much|ticket prices?|how expensive)\b/.test(text) ? 'prices'
    : /\b(ngoi (?:o dau|cho nao|vi tri nao|hang nao)|ghe (?:so may|nao vay|o dau|hang nao)|cho nao vay|which seats?)\b/.test(text) ? 'places'
    : /\b(noi ve gi|tom tat|noi dung|cot truyen|ke ve gi|what is it about|synopsis)\b/.test(text) ? 'story'
    : /\b(dai bao lau|may phut|thoi luong|may gio (het|xong|ket thuc)|ket thuc luc may|how long)\b/.test(text) ? 'duration'
    : /\b(tai sao|vi sao|ly do|why)\b/.test(text) ? 'why'
    : /\b(ai dong|ai dong vai|dien vien nao|ai dao dien|dao dien la ai|who stars|who directed)\b/.test(text) ? 'cast' : undefined;
  const focus = input.focus || input.choices[0];
  const refining = Boolean(input.focus || input.choices.length) && /\b(ghe doi|ghe giua|ghe vip|ghe thuong|loi di|hang|cho ngoi|seats?)\b/.test(text)
    || Boolean(input.focus) && /\bve\b/.test(text);
  if (focus && question !== 'compare' && (question || refining || /\b(suat nay|phim nay|lua chon nay|this one|this film)\b/.test(text))
    && !movie && !day && !hasTime && !ordinal && !genre && !similar) p.showtimeId = focus;
  const reviewOnly = /\b(thanh toan|giu ghe|dat luon|chot ve|book now|buy now|pay now)\b/.test(text);
  const hasSearch = movie || places.length || row || groups.length || question || couples || party || budget || day || hasTime || genre || family || ordinal || format || reset || shortFilm
    || /\b(ghe|suat|ve|doi sang|loi di|hang sau|hang dau|hang cuoi|mot minh|phim nay|hen ho|cap doi|vip|lich chieu|hom nay|cuoi tuan|phim nao|phim gi|tim phim|chua biet xem|xem gi|what films|what movies|dang chieu|phim khac|phim ngan|goi y|re hon|re nhat|tiet kiem|som|muon hon|tre hon|tat ca|bo loc|bo ngay|bo gio|bo ngan sach|moi ngay|ngay nao|any|showtimes|tickets|cheap|cheapest|earlier|later)\b/.test(text);
  const thematic = /\bphim ve (?!\d|ghe|doi|cho|gia|vip|re|thuong)/.test(text) || raw.includes('phim về') || /\b(cau chuyen|chuyen gia dinh|ke ve|noi ve|cam xuc|tam trang|giong nhu|giong phim|nhe nhang|thu gian|kich tinh|hai huoc|am ap|chua lanh|tieu de|dao dien|nhu phim|feel good|something|story about)\b/.test(text);
  const singleName = !hasSearch && /^[a-z]{4,40}$/i.test(input.message.trim())
    && !/^(comedy|happy|funny|relax|fun|scary|dream|space|sad|romantic|phim|movies|cinema|horror|thriller|love|kids|family)$/.test(text);
  const standalone = !hasSearch && (singleName || similarTitles(input.message, titles).length > 0);
  const named = edition || (!similar && !movie && !genre && !thematic && !family && !reviewOnly && !question
    && (requestedTitle(input.message) || (standalone && input.message.trim().slice(0, 80))));
  if (named) {
    p.unknownTitle = named;
    delete p.similarTo;
    delete p.movieId;
    delete p.showtimeId;
    delete p.genre;
    delete p.theme;
  } else if (text && !similar && !movie && !genre && !question && !reviewOnly && (!hasSearch || thematic)) {
    delete p.unknownTitle;
    p.theme = input.message;
    delete p.similarTo;
    if (!genre) delete p.genre;
    delete p.movieId;
    delete p.showtimeId;
  }
  p.people ??= 2;
  return { preferences: p, reviewOnly, question, likeSelection: similar && !rejected && !switchGenre && !p.similarTo };
};
