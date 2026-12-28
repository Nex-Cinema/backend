import { normalize, termsFor } from '../../../utils/movieTitles';

export type Title = { id: string; title: string };

// Match the whole title before considering shorter aliases inside it. In
// "thay vì Avengers: Endgame" both Avengers and Endgame are being rejected.
const decline = /\b(?:khong(?: (?:phai|con|he|can|chon|thich|muon|lay|xem|noi|nhac|tim)){0,3}|dung (?:noi|nhac|goi y|tim|chon|lay|chieu)|bo qua|loai tru|thay vi|tru|not|instead of|except|skip|don t want)(?: (?:la|ve|den|toi|xem|cai|bo|phim|the loai|the|movie|film))*$/;
const change = /\b(?:doi sang|chuyen sang|y (?:toi|minh|em|anh|tao) la|(?:toi|minh|em|anh|tao) (?:muon|can|da bao|noi)|ma la|chu la|switch to|i meant)(?: (?:xem|cai|bo|phim|the loai|the|movie|film))*$/;
export const declined = (before: string) => decline.test(before.trim());
export const corrected = (before: string) => change.test(before.trim());

// Keep "không, phim …" (correcting the previous turn) distinct from
// "không phải phim …" (rejecting the following title or genre).
export const subjectWords = (message: string) => normalize(message.normalize('NFC')
  .replace(/(?:^|\s)kh[oô]ng\s*[,;.!?]+/giu, ' ')
  .replace(/(^|\s)hài(?!\s+hước)(?=$|[\s,;.!?])/giu, '$1hai huoc'));

export const findMovie = (text: string, titles: Title[]) => {
  const words = ' ' + text + ' ';
  const hits: { movie: Title; start: number; end: number; partial: boolean }[] = [];
  for (const movie of titles) {
    const terms = termsFor(movie.title);
    const tokens = normalize(movie.title).split(' ').filter(token => token.length >= 5
      && !['movie', 'phim', 'cinema', 'trong', 'nhung', 'nguoi', 'story', 'phieu'].includes(token));
    for (const name of new Set([...terms, ...tokens])) {
      const target = ' ' + name + ' ';
      for (let i = words.indexOf(target); i >= 0; i = words.indexOf(target, i + 1)) {
        hits.push({ movie, start: i, end: i + name.length, partial: !terms.includes(name) });
      }
    }
  }
  const mentions = hits.filter(hit => !hits.some(other => other.start <= hit.start && other.end >= hit.end
    && (other.start < hit.start || other.end > hit.end)));
  const positive = mentions.filter(hit => !declined(text.slice(0, hit.start)));
  const exact = positive.filter(hit => !hit.partial);
  const candidates = exact.length ? exact : new Set(positive.map(hit => hit.movie)).size === 1 ? positive : [];
  const selected = candidates.sort((a, b) => b.start - a.start)[0];
  const rejected = mentions.find(hit => declined(text.slice(0, hit.start)));
  return { selected, rejected: rejected?.movie };
};

// A short alias must not turn "Inside Out 3" into "Inside Out 2". Check the
// longest matching alias and leave ticket counts and time qualifiers intact.
export const differentEdition = (message: string, movie: Title) => {
  const words = normalize(message);
  const terms = termsFor(movie.title).sort((a, b) => b.length - a.length);
  for (const term of terms) {
    const index = (` ${words} `).indexOf(` ${term} `);
    if (index < 0) continue;
    const tail = words.slice(index + term.length).trim();
    const edition = tail.match(/^(?:(?:part|phan|chapter|tap) (?:\d{1,2}|mot|hai|ba|bon|one|two|three|four)|\d{1,2})\b/);
    if (!edition || /^\d+ (?:ve|ghe|nguoi|khach|ban|gio|phut|tuoi|tickets?|people|seats?|pm|am)\b/.test(tail)) return;
    const label = `${term} ${edition[0]}`;
    const version = (value: string) => value.replace(/\b(?:part|phan|chapter|tap) /g, '')
      .replace(/\b(mot|one)\b/g, '1').replace(/\b(hai|two)\b/g, '2')
      .replace(/\b(ba|three)\b/g, '3').replace(/\b(bon|four)\b/g, '4');
    if (terms.some(name => version(name) === version(label))) return;
    // Retain spelling and accents when the message contains a plain title.
    const actual = message.trim().split(/\s+/);
    const start = words.slice(0, index).trim().split(' ').filter(Boolean).length;
    const candidate = actual.slice(start, start + label.split(' ').length).join(' ').replace(/[.,;!?]+$/, '');
    return (normalize(candidate) === label ? candidate : label).slice(0, 80);
  }
  return undefined;
};

// A named film needs an explicit answer. Never quietly replace “2 vé phim
// Avatar” with whatever happens to screen first. Leave mood and genre requests
// to semantic matching. Capture just the title, excluding other constraints.
const nonTitle = /^(?:rap|ngoi|bao|may|nao|khoang|tam|hang|tren|luc|buoi|di|day|sat|tiet|giam|nguoi|giua|ve|cho|o|co|gi|nay|hay|giup|dang|sap|chieu|con|duoc|giong|ke|noi|lien|the|gia|tre|khac|moi|de|tu|den|duoi|sau|truoc|toi|sang|mai|hom|ngay|cuoi|thu|ngan|dai|vao|mot|hai|ba|bon|nam|bay|chin|dat|xem|phim|suat|ghe|re|nhanh|gan|doi|trong|khong|thuong|vip|imax|2d|3d|4dx|[a-z]\d{1,2}|tickets?|seats?|to|some|a|for|today|tonight|tomorrow|any|cheap|after|before|under|from|at|on|in|\d+[\w]*)\b/;
const trailer = /^(?:hom|toi|sang|mai|chieu|luc|vao|ngay|thu|buoi|cuoi|cho|voi|truoc|sau|tu|duoi|gia|ghe|hang|day|suat|o|co|khong|nhe|di|a|nha|la|ve|dang|chua|duoc|con|vip|imax|2d|3d|4dx|for|today|tomorrow|tonight|after|before|at|under|on|\d{1,2}h\d*|\d+k)$/;
export const requestedTitle = (message: string) => {
  const quoted = message.match(/["“]([^"”\n]{2,80})["”]/)?.[1];
  if (quoted) return quoted.trim();
  const words = message.trim().split(/\s+/);
  const normalized = words.map(normalize);
  // Prefer a movie marker over a later ticket count, as in “phim Avatar, 2 vé”.
  let position = -1;
  let ticket = -1;
  normalized.forEach((word, i) => {
    if (/^(phim|movie|film|xem|watch|see)$/.test(word)) position = i;
    if (/^(ve|tickets?|want)$/.test(word)) ticket = i;
  });
  if (position < 0) position = ticket;
  if (position < 0) return undefined;
  // “cạnh nhau” and “Cánh Buồm” share a first word after removing accents.
  if (/^canh (nhau|loi|ghe|man|ben|cua|toi|ban|minh)\b/.test(normalized.slice(position + 1).join(' '))) return undefined;
  // A preposition can begin a title after an explicit film marker. Keep
  // unrecognized names for clarification, but leave prices and rows as filters.
  const first = normalized[position + 1];
  const second = normalized[position + 2];
  const possibleName = /^(phim|film|movie)$/.test(normalized[position]) &&
    /^(tren|duoi|truoc|sau)$/.test(first) && second && !nonTitle.test(second) && !trailer.test(second) &&
    !/^(man|phong|ung|app|web|day|mang|netflix|menu|danh|he|gio|mat|khi|nay|do|kia|tuan|thang|le|tet|bua)$/.test(second);
  const parts: string[] = [];
  for (let i = position + 1; i < words.length && parts.length < 10; i++) {
    const word = normalized[i];
    if (!word || (!parts.length && !possibleName && nonTitle.test(word)) || (parts.length && trailer.test(word))) break;
    if (parts.length && /^\d+$/.test(word) && /^(?:nguoi|ghe|ve|gio|tickets?|people|seats?|pm|am)$/.test(normalized[i + 1] || '')) break;
    parts.push(words[i]);
    if (/[,;!?]$/.test(words[i])) break;
  }
  const name = parts.join(' ').replace(/[,.;!?]+$/, '').trim().slice(0, 80);
  return name.length >= 2 ? name : undefined;
};

// Typo matches can be suggested for confirmation, never applied automatically.
const oneTypo = (a: string, b: string) => {
  if (a.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  return a.slice(i + 1) === b.slice(i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
};

export const similarTitles = (name: string, titles: Title[]) => {
  const query = normalize(name);
  return titles.filter(movie => termsFor(movie.title).some(term =>
    oneTypo(query, term) || (query.length >= 3 && (term.startsWith(query + ' ') || query.startsWith(term + ' '))))).slice(0, 3);
};
