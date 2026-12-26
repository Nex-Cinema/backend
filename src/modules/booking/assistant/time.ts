import { normalize, type Preferences } from './contract';

const numbers: Record<string, number> = {
  mot: 1, hai: 2, ba: 3, bon: 4, nam: 5, sau: 6, bay: 7, tam: 8, chin: 9, muoi: 10,
  'muoi mot': 11, 'muoi hai': 12,
};

// Spoken Vietnamese and clock notation. A time must carry either a preposition
// or an hour unit so "hai vé" and "thứ bảy" never become clock readings.
const clock = /\b(?:(ket thuc|tan phim|ve nha|xem xong|xong|ra khoi rap|finish|end|ends?) )?(?:(sau|tu|truoc|den|luc|vao|khoang|around|after|from|before|until|at|by) )?(\d{1,2}|mot|hai|ba|bon|nam|sau|bay|tam|chin|muoi mot|muoi hai|muoi)(?:\s*(gio|h|am|pm)(?:\s*(\d{1,2}|ruoi)(?: phut)?(?! (?:ve|ghe|nguoi|khach)))?)?(?: (sang|toi|chieu|pm|am))?\b/g;
const lowerBound = /^(sau|tu|from|after)$/;
const upperBound = /^(truoc|before|den|until)$/;

export const readTime = (raw: string, p: Preferences) => {
  const text = normalize(raw.replace(/sáu/g, '6').replace(/tôi/g, 'minh')
    .replace(/(\d{1,2}):(\d{2})/g, '$1h$2').replace(/(?:đổi|chuyển) sang/g, 'doi'))
    .replace(/\b(\d{1,2}|mot|hai|ba|bon|nam|sau|bay|tam|chin|muoi) ruoi\b/g, '$1 gio ruoi');
  let start = false;
  let finish = false;
  const matches = [...text.matchAll(clock)].filter((match) => {
    const [, end, prefix, , unit] = match;
    if (!unit && !prefix && !end) return false;
    if (!unit && /^(?: ve| ghe| nguoi| phut| tram| nghin| ngan)\b/.test(text.slice(match.index! + match[0].length))) return false;
    return true;
  });
  const explicitEvening = /\b(toi nay|toi mai|buoi toi|buoi chieu|chieu nay|chieu mai|tonight|evening|afternoon)\b/.test(text);
  // If a range like "từ 8 giờ đến 11 giờ" has ascending hours <= 12 with no
  // explicit evening/afternoon marker, interpret the range in AM/daytime so
  // 8:00 does not jump to 20:00 and become an invalid range (20:00..11:00).
  const isDaytimeRange = !explicitEvening && matches.some((m, i) => {
    const next = matches[i + 1];
    if (!next || !lowerBound.test(m[2] || '') || !upperBound.test(next[2] || '')) return false;
    if (m[6] || next[6] || m[4] === 'pm' || next[4] === 'pm') return false;
    const h1 = numbers[m[3]] ?? Number(m[3]);
    const h2 = numbers[next[3]] ?? Number(next[3]);
    return h1 >= 1 && h1 <= 11 && h2 >= 1 && h2 <= 12 && h1 < h2;
  });
  for (const match of matches) {
    const [, end, prefix, value, unit, minute, period] = match;
    let h = numbers[value] ?? Number(value);
    const m = minute === 'ruoi' ? 30 : Number(minute || 0);
    if (h > 23 || m > 59 || ((unit === 'am' || unit === 'pm') && h > 12)) return 'invalid';
    const morning = isDaytimeRange || period === 'sang' || unit === 'am' || period === 'am' || /\b(buoi sang|sang mai|sang nay|morning)\b/.test(text);
    if (h === 12 && morning) h = 0;
    else if (h < 12 && h > 0 && !morning && (h <= 8 || unit === 'pm' || period === 'pm'
      || period === 'toi' || period === 'chieu' || explicitEvening)) h += 12;
    const minutes = h * 60 + m;
    if (end || prefix === 'by') {
      p.endBy = minutes;
      finish = true;
      continue;
    }
    if (!start) {
      delete p.after;
      delete p.strictAfter;
      delete p.before;
      start = true;
    }
    if (prefix === 'khoang' || prefix === 'around') {
      p.after = Math.max(0, minutes - 30);
      p.before = Math.min(1440, minutes + 31);
    } else if (upperBound.test(prefix)) p.before = minutes;
    else {
      p.after = minutes;
      if (prefix === 'sau' || prefix === 'after') p.strictAfter = true;
      if (!lowerBound.test(prefix)) p.before = minutes + 1;
    }
  }
  if (start) return p.after !== undefined && p.before !== undefined && p.after + Number(Boolean(p.strictAfter)) >= p.before ? 'invalid' : 'set';

  if (/\b(toi nay|toi mai|toi thu|toi chu nhat|toi t[2-7]|toi cn|buoi toi|tonight|evening)\b/.test(text)) {
    p.after = 1080;
    delete p.before;
  } else if (/\b(buoi chieu|chieu nay|chieu mai|chieu thu|chieu chu nhat|chieu t[2-7]|chieu cn|afternoon)\b/.test(text)) {
    p.after = 720;
    p.before = 1080;
  } else if (/\b(buoi sang|sang mai|sang nay|sang thu|sang chu nhat|sang t[2-7]|sang cn|morning)\b/.test(text)) {
    p.before = 720;
    delete p.after;
  } else return finish ? 'set' : 'none';
  delete p.strictAfter;
  return 'set';
};
