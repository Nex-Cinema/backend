export const normalize = (s: string) => s.toLowerCase().normalize('NFD')
  .replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, ' ').trim();

// Alternative names are only search terms. An offer must still match an
// active catalog record by ID and a screening with a live seat block.
const alternateTitles: [string, string[]][] = [
  ['Spirited Away', ['vung dat linh hon', 'sen va chihiro']],
  ['Inside Out 2', ['nhung manh ghep cam xuc 2', 'nhung manh ghep cam xuc', 'inside out hai', 'inside out']],
  ['Inception', ['ke danh cap giac mo', 'ke cap giac mo']],
  ['Avengers: Endgame', ['biet doi sieu anh hung hoi ket', 'biet doi sieu anh hung', 'avengers hoi ket', 'endgame']],
  ['Parasite', ['ky sinh trung', 'ki sinh trung']],
  ['Spider-Man: No Way Home', ['nguoi nhen khong con nha', 'nguoi nhen', 'spiderman', 'spider man', 'no way home']],
  ['Dune: Part Two', ['hanh tinh cat phan hai', 'hanh tinh cat', 'dune 2', 'dune hai', 'dune']],
  ['Interstellar', ['ho den tu than', 'xuyen khong gian']],
  ['The Lion King', ['vua su tu', 'lion king']],
];
const localNames = new Map(alternateTitles.map(([title, names]) => [normalize(title), names]));

export const aliasesMatching = (keyword: string) => {
  const query = normalize(keyword);
  return query.length < 3 ? [] : alternateTitles.filter(([title, names]) =>
    [normalize(title), ...names].some(name => name.includes(query))).map(([title]) => title);
};

export const termsFor = (title: string) => {
  const name = normalize(title);
  return [name, ...(localNames.get(name) || [])].filter(Boolean);
};
