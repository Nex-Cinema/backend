export const normalize = (s: string) => s.toLowerCase().normalize('NFD')
  .replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, ' ').trim();

// Alternative names are only search terms. An offer must still match an
// active catalog record by ID and a screening with a live seat block.
const alternateTitles: [string, string[]][] = [
  ['Spirited Away', ['vung dat linh hon', 'sen va chihiro']],
  ['Inside Out 2', ['nhung manh ghep cam xuc 2', 'nhung manh ghep cam xuc', 'inside out hai', 'inside out']],
  ['Inception', ['ke danh cap giac mo', 'ke cap giac mo']],
  ['Avengers: Endgame', ['biet doi sieu anh hung hoi ket', 'biet doi sieu anh hung', 'avengers hoi ket', 'endgame']],
  ['Avengers: Doomsday', ['avengers ngay tan the', 'biet doi sieu anh hung ngay tan the', 'ngay tan the',
    'doomsday', 'avengers 5', 'avengers phan 5', 'avengers phan nam']],
  ['Parasite', ['ky sinh trung', 'ki sinh trung']],
  ['Spider-Man: No Way Home', ['nguoi nhen khong con nha', 'nguoi nhen', 'spiderman', 'spider man', 'no way home']],
  ['Dune: Part Two', ['hanh tinh cat phan hai', 'hanh tinh cat', 'dune 2', 'dune hai', 'dune']],
  ['Dune: Part Three', ['dune 3', 'dune ba', 'dune phan 3', 'dune phan ba', 'dune part 3',
    'hanh tinh cat phan ba', 'hanh tinh cat phan 3', 'hanh tinh cat 3', 'dune hanh tinh cat phan ba']],
  ['Interstellar', ['ho den tu than', 'xuyen khong gian']],
  ['The Lion King', ['vua su tu', 'lion king']],
  ['Coco', ['hoi ngo dieu ky']],
  ['Your Name', ['ten cau la gi', 'kimi no na wa']],
  ['The Conjuring', ['am anh kinh hoang', 'conjuring']],
  ['La La Land', ['nhung ke kho mo']],
  ['The Dark Knight', ['ky si bong dem', 'batman', 'dark knight']],
  ['Avatar: The Way of Water', ['avatar 2', 'avatar dong chay cua nuoc', 'dong chay cua nuoc', 'the way of water']],
  ['Top Gun: Maverick', ['phi cong sieu dang', 'top gun', 'maverick']],
  ['A Quiet Place', ['vung dat cam lang', 'quiet place']],
  ['Suzume', ['khoa chat cua nao suzume', 'suzume no tojimari']],
  ['Kung Fu Panda 4', ['gau truc kung fu 4', 'gau truc kung fu', 'kung fu panda']],
  ['Deadpool & Wolverine', ['deadpool va wolverine', 'deadpool', 'wolverine']],
  ['Toy Story 4', ['cau chuyen do choi 4', 'cau chuyen do choi', 'toy story']],
  ['Zootopia 2', ['phi vu dong troi 2', 'phi vu dong troi', 'zootopia']],
  ['Joker', ['ga he']],
  ['Oppenheimer', ['cha de bom nguyen tu']],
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
