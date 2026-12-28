import {
  GioiHanTuoi,
  KenhDatVe,
  PhuongThucThanhToan,
  Prisma,
  PrismaClient,
  Role,
  TrangThaiGheSuatChieu,
  TrangThaiGiaoDich,
  TrangThaiHoanTien,
  TrangThaiPhieuDatVe,
} from '@prisma/client';
import bcrypt from 'bcrypt';
import { calculateSeatPrice } from '../src/utils/seatPricing';
import { SAMPLE_PROJECTION } from '../src/shared/sampleProjection';

const prisma = new PrismaClient();

const SALT_ROUNDS = 10;
const DEFAULT_PASSWORD = '123456';
const DEFAULT_HOLD_MINUTES = 10;
const INSERT_CHUNK_SIZE = 1000;

// Vietnam (UTC+7) wall-clock helpers matching src/utils/showtimeDateTime.ts.
const cinemaDate = (offsetInDays = 0): Date => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const date = new Date(Date.UTC(Number(value.year), Number(value.month) - 1, Number(value.day)));
  date.setUTCDate(date.getUTCDate() + offsetInDays);
  return date;
};

const showtimeClock = (hour: number, minute = 0): Date =>
  new Date(Date.UTC(1970, 0, 1, hour, minute, 0));

const isWeekend = (date: Date): boolean => {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
};

const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);
const minutesFromNow = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);
const atDayHour = (dayOffset: number, hour: number, minute = 0): Date => {
  const base = cinemaDate(dayOffset);
  return new Date(base.getTime() + (hour * 60 + minute - 7 * 60) * 60_000);
};

interface SeatMapBlueprint {
  key: 'r2d' | 'imax' | 'r3d' | 'r4dx';
  roomName: string;
  seatMapName: string;
  roomTypeName: '2D Standard' | 'IMAX Ultimate' | '3D Premium' | '4DX Motion';
  rows: number;
  cols: number;
  aisleCols: number[];
  coupleRow?: number; // 1-indexed
  coupleStartCols: number[];
  vipStartRow: number; // 1-indexed
}

const ROOM_BLUEPRINTS: SeatMapBlueprint[] = [
  {
    key: 'r2d',
    roomName: 'Phòng 01 · 2D Standard',
    seatMapName: 'Sơ đồ 2D 7x9 (Lối đi giữa)',
    roomTypeName: '2D Standard',
    rows: 7,
    cols: 9,
    aisleCols: [5],
    coupleRow: 7,
    coupleStartCols: [1, 3, 6, 8],
    vipStartRow: 3,
  },
  {
    key: 'imax',
    roomName: 'Phòng 02 · IMAX Ultimate',
    seatMapName: 'Sơ đồ IMAX 8x12 (2 lối đi)',
    roomTypeName: 'IMAX Ultimate',
    rows: 8,
    cols: 12,
    aisleCols: [3, 10],
    coupleRow: 8,
    coupleStartCols: [1, 4, 6, 8, 11],
    vipStartRow: 3,
  },
  {
    key: 'r3d',
    roomName: 'Phòng 03 · 3D Premium',
    seatMapName: 'Sơ đồ 3D 6x9 (Lối đi giữa)',
    roomTypeName: '3D Premium',
    rows: 6,
    cols: 9,
    aisleCols: [5],
    coupleRow: 6,
    coupleStartCols: [1, 3, 6, 8],
    vipStartRow: 3,
  },
  {
    key: 'r4dx',
    roomName: 'Phòng 04 · 4DX Motion',
    seatMapName: 'Sơ đồ 4DX 6x7 (Lối đi giữa)',
    roomTypeName: '4DX Motion',
    rows: 6,
    cols: 7,
    aisleCols: [4],
    coupleStartCols: [],
    vipStartRow: 3,
  },
];

const CUSTOMER_ACCOUNTS = [
  { username: 'khachhang01', fullName: 'Trần Thị Bích', email: 'khachhang01@gmail.com', phone: '0901000003', male: false, dob: '2000-03-20' },
  { username: 'khachhang02', fullName: 'Nguyễn Văn An', email: 'khachhang02@gmail.com', phone: '0901000004', male: true, dob: '1998-05-15' },
  { username: 'khachhang03', fullName: 'Lê Thị Mai', email: 'khachhang03@gmail.com', phone: '0901000005', male: false, dob: '2001-08-22' },
  { username: 'khachhang04', fullName: 'Phạm Đức Hùng', email: 'khachhang04@gmail.com', phone: '0901000006', male: true, dob: '1995-12-03' },
  { username: 'khachhang05', fullName: 'Trương Hoàng Yến', email: 'khachhang05@gmail.com', phone: '0901000007', male: false, dob: '2000-02-14' },
  { username: 'khachhang06', fullName: 'Đỗ Minh Tuấn', email: 'khachhang06@gmail.com', phone: '0901000008', male: true, dob: '1997-07-30' },
  { username: 'khachhang07', fullName: 'Võ Ngọc Linh', email: 'khachhang07@gmail.com', phone: '0901000009', male: false, dob: '2002-11-09' },
  { username: 'khachhang08', fullName: 'Hoàng Gia Bảo', email: 'khachhang08@gmail.com', phone: '0901000010', male: true, dob: '1996-04-18' },
];

interface MovieSeed {
  title: string;
  duration: number;
  genres: string;
  startOffset: number;
  endOffset: number | null;
  director: string;
  cast: string;
  rating: GioiHanTuoi;
  overview: string;
  trailer: string;
  trailer3D?: string;
  poster: string;
  nowShowing: boolean;
}

// Runtime and age classification follow the Vietnamese theatrical listings.
// The screening calendar below remains relative to the day the demo runs.
const NEW_RELEASES: MovieSeed[] = [
  {
    title: 'Avengers: Doomsday',
    duration: 150,
    genres: 'Hành động, Khoa học viễn tưởng, Phiêu lưu',
    startOffset: -10,
    endOffset: 45,
    director: 'Anthony Russo, Joe Russo',
    cast: 'Robert Downey Jr., Pedro Pascal, Chris Hemsworth, Patrick Stewart, Chris Evans',
    rating: GioiHanTuoi.C13,
    overview: 'Khi Doctor Doom đe dọa nhiều thế giới cùng lúc, các Avengers phải tìm tiếng nói chung với những đồng minh đến từ các vũ trụ khác.',
    trailer: 'https://www.youtube.com/watch?v=irVNGjRFZGk',
    poster: 'https://image.tmdb.org/t/p/w500/inryWtGNy6AYmZgV8qhMF1F9YUY.jpg',
    nowShowing: true,
  },
  {
    title: 'Dune: Part Three',
    duration: 150,
    genres: 'Khoa học viễn tưởng, Phiêu lưu, Chính kịch',
    startOffset: -12,
    endOffset: 45,
    director: 'Denis Villeneuve',
    cast: 'Timothée Chalamet, Zendaya, Anya Taylor-Joy, Robert Pattinson, Jason Momoa',
    rating: GioiHanTuoi.C16,
    overview: 'Trên ngai hoàng đế, Paul Atreides phải đối diện với hệ quả của cuộc thánh chiến và một âm mưu có thể thay đổi vận mệnh của Chani lẫn Arrakis.',
    trailer: 'https://www.youtube.com/watch?v=NdvqHc56lE0',
    poster: 'https://image.tmdb.org/t/p/w500/dsxmCGa2gxxtHO20G3T6W5OgcXE.jpg',
    nowShowing: true,
  },
];

const MOVIES: MovieSeed[] = [
  // Preserve existing movie indices used by the booking fixtures.
  {
    title: 'Avengers: Endgame',
    duration: 181,
    genres: 'Hành động, Khoa học viễn tưởng',
    startOffset: -30,
    endOffset: 45,
    director: 'Anthony Russo, Joe Russo',
    cast: 'Robert Downey Jr., Chris Evans, Mark Ruffalo, Chris Hemsworth, Scarlett Johansson',
    rating: GioiHanTuoi.C13,
    overview: 'Sau sự kiện thảm khốc của Infinity War, các Avengers còn sống tập hợp lại để đảo ngược cú búng tay và khôi phục vũ trụ.',
    trailer: 'https://www.youtube.com/watch?v=TcMBFSGVi1c',
    poster: 'https://image.tmdb.org/t/p/w500/or06FN3Dka5tukK1e9sl16pB3iy.jpg',
    nowShowing: true,
  },
  {
    title: 'Inception',
    duration: 148,
    genres: 'Khoa học viễn tưởng, Hành động',
    startOffset: -20,
    endOffset: 50,
    director: 'Christopher Nolan',
    cast: 'Leonardo DiCaprio, Joseph Gordon-Levitt, Elliot Page, Tom Hardy',
    rating: GioiHanTuoi.C13,
    overview: 'Dom Cobb là bậc thầy xâm nhập giấc mơ, nhận nhiệm vụ gieo một ý tưởng vào tiềm thức mục tiêu để đổi lấy đường về nhà.',
    trailer: 'https://www.youtube.com/watch?v=YoHD9XEInc0',
    poster: 'https://image.tmdb.org/t/p/w500/oYuLEt3zVCKq57qu2F8dT7NIa6f.jpg',
    nowShowing: true,
  },
  {
    title: 'Spider-Man: No Way Home',
    duration: 148,
    genres: 'Hành động, Khoa học viễn tưởng',
    startOffset: -18,
    endOffset: 60,
    director: 'Jon Watts',
    cast: 'Tom Holland, Zendaya, Benedict Cumberbatch, Willem Dafoe',
    rating: GioiHanTuoi.C13,
    overview: 'Khi danh tính bị lộ, Peter Parker nhờ Doctor Strange giúp đỡ nhưng phép thuật bị vỡ, mở ra đa vũ trụ đầy hiểm nguy.',
    trailer: 'https://www.youtube.com/watch?v=JfVOs4VSpmA',
    poster: 'https://image.tmdb.org/t/p/w500/1g0dhYtq4irTY1GPXvft6k4YLjm.jpg',
    nowShowing: true,
  },
  {
    title: 'Parasite',
    duration: 132,
    genres: 'Tâm lý, Giật gân',
    startOffset: -25,
    endOffset: 40,
    director: 'Bong Joon Ho',
    cast: 'Song Kang-ho, Lee Sun-kyun, Cho Yeo-jeong, Choi Woo-shik',
    rating: GioiHanTuoi.C18,
    overview: 'Một gia đình nghèo khéo léo lần lượt vào làm việc cho gia đình thượng lưu Park trước khi bí mật dưới tầng hầm phá vỡ tất cả.',
    trailer: 'https://www.youtube.com/watch?v=SEUXfv87Wpk',
    poster: 'https://image.tmdb.org/t/p/w500/7IiTTgloJzvGI1TAYymCfbfl3vT.jpg',
    nowShowing: true,
  },
  {
    title: 'Inside Out 2',
    duration: 96,
    genres: 'Hoạt hình, Gia đình, Hài hước',
    startOffset: -15,
    endOffset: 55,
    director: 'Kelsey Mann',
    cast: 'Amy Poehler, Maya Hawke, Phyllis Smith, Lewis Black',
    rating: GioiHanTuoi.P,
    overview: 'Khi Riley bước vào tuổi dậy thì, trung tâm điều khiển cảm xúc bất ngờ chào đón Lo Âu cùng nhiều cảm xúc mới tinh nghịch.',
    trailer: 'https://www.youtube.com/watch?v=LEjhY15eCx0',
    poster: 'https://image.tmdb.org/t/p/w500/vpnVM9B6NMmQpWeZvzLvDESb2QY.jpg',
    nowShowing: true,
  },
  {
    title: 'Spirited Away',
    duration: 125,
    genres: 'Hoạt hình, Kỳ ảo, Gia đình',
    startOffset: -22,
    endOffset: 65,
    director: 'Hayao Miyazaki',
    cast: 'Rumi Hiiragi, Miyu Irino, Mari Natsuki',
    rating: GioiHanTuoi.P,
    overview: 'Cô bé Chihiro lạc vào vùng đất linh hồn huyền bí và phải làm việc trong nhà tắm công cộng để giải cứu cha mẹ mình.',
    trailer: 'https://www.youtube.com/watch?v=ByXuk9QqQkk',
    poster: 'https://image.tmdb.org/t/p/w500/39wmItIWsg5sZMyRUHLkWBcuVCM.jpg',
    nowShowing: true,
  },
  {
    title: 'Dune: Part Two',
    duration: 166,
    genres: 'Khoa học viễn tưởng, Phiêu lưu',
    startOffset: -28,
    endOffset: 35,
    director: 'Denis Villeneuve',
    cast: 'Timothée Chalamet, Zendaya, Rebecca Ferguson, Austin Butler',
    rating: GioiHanTuoi.C13,
    overview: 'Paul Atreides liên minh với người Fremen trên hành tinh cát Arrakis để đòi lại công lý cho gia tộc và định đoạt tương lai vũ trụ.',
    trailer: 'https://www.youtube.com/watch?v=Way9Dexny3w',
    poster: 'https://image.tmdb.org/t/p/w500/1pdfLvkbY9ohJlCjQH2CZjjYVvJ.jpg',
    nowShowing: true,
  },
  {
    title: 'Interstellar',
    duration: 169,
    genres: 'Khoa học viễn tưởng, Phiêu lưu',
    startOffset: -19,
    endOffset: null,
    director: 'Christopher Nolan',
    cast: 'Matthew McConaughey, Anne Hathaway, Jessica Chastain',
    rating: GioiHanTuoi.C13,
    overview: 'Một nhóm phi hành gia vượt qua lỗ sâu ngoài Sao Thổ để tìm hành tinh mới có thể cứu lấy tương lai của nhân loại.',
    trailer: 'https://www.youtube.com/watch?v=zSWdZVtXT7E',
    poster: 'https://image.tmdb.org/t/p/w500/gEU2QniE6E77NI6lCU6MxlNBvIx.jpg',
    nowShowing: true,
  },
  {
    title: 'Coco',
    duration: 105,
    genres: 'Hoạt hình, Gia đình, Âm nhạc',
    startOffset: -16,
    endOffset: 48,
    director: 'Lee Unkrich',
    cast: 'Anthony Gonzalez, Gael García Bernal, Benjamin Bratt',
    rating: GioiHanTuoi.P,
    overview: 'Cậu bé Miguel mơ trở thành nhạc sĩ và vô tình bước vào Vùng đất của người chết để khám phá bí mật gia đình.',
    trailer: 'https://www.youtube.com/watch?v=Rvr68u6k5sI',
    poster: 'https://image.tmdb.org/t/p/w500/gGEsBPAijhVUFoiNpgZXqRVWJt2.jpg',
    nowShowing: true,
  },
  {
    title: 'Your Name',
    duration: 106,
    genres: 'Hoạt hình, Tình cảm, Kỳ ảo',
    startOffset: -14,
    endOffset: 42,
    director: 'Makoto Shinkai',
    cast: 'Ryunosuke Kamiki, Mone Kamishiraishi',
    rating: GioiHanTuoi.P,
    overview: 'Hai học sinh sống ở hai nơi xa lạ bất ngờ hoán đổi cơ thể trong giấc mơ và bắt đầu hành trình tìm gặp nhau qua thời gian.',
    trailer: 'https://www.youtube.com/watch?v=xU47nhruN-Q',
    poster: 'https://image.tmdb.org/t/p/w500/q719jXXEzOoYaps6babgKnONONX.jpg',
    nowShowing: true,
  },
  {
    title: 'The Conjuring',
    duration: 112,
    genres: 'Kinh dị, Giật gân',
    startOffset: -17,
    endOffset: 30,
    director: 'James Wan',
    cast: 'Vera Farmiga, Patrick Wilson, Lili Taylor',
    rating: GioiHanTuoi.C18,
    overview: 'Vợ chồng điều tra hiện tượng siêu nhiên Ed và Lorraine Warren nhận lời giúp một gia đình bị thế lực tà ác quấy phá.',
    trailer: 'https://www.youtube.com/watch?v=k10ETZ41q5o',
    poster: 'https://image.tmdb.org/t/p/w500/wVYREutTvI2tmxr6ujrHT704wGF.jpg',
    nowShowing: true,
  },
  {
    title: 'La La Land',
    duration: 128,
    genres: 'Tình cảm, Hài hước, Tâm lý',
    startOffset: -12,
    endOffset: 52,
    director: 'Damien Chazelle',
    cast: 'Ryan Gosling, Emma Stone, John Legend',
    rating: GioiHanTuoi.C13,
    overview: 'Câu chuyện tình yêu và ước mơ giữa một nghệ sĩ jazz và một nữ diễn viên trẻ tại thành phố Los Angeles hoa lệ.',
    trailer: 'https://www.youtube.com/watch?v=0pdqf4P9MB8',
    poster: 'https://image.tmdb.org/t/p/w500/uDO8zWDhfWwoFdKS4fzkUJt0Rf0.jpg',
    nowShowing: true,
  },
  {
    title: 'The Dark Knight',
    duration: 152,
    genres: 'Hành động, Tội phạm, Tâm lý',
    startOffset: -21,
    endOffset: 49,
    director: 'Christopher Nolan',
    cast: 'Christian Bale, Heath Ledger, Aaron Eckhart, Gary Oldman',
    rating: GioiHanTuoi.C16,
    overview: 'Batman phải đối mặt với Joker — kẻ tội phạm thiên tài gieo rắc hỗn loạn để thử thách ranh giới đạo đức của thành phố Gotham.',
    trailer: 'https://www.youtube.com/watch?v=EXeTwQWrcwY',
    poster: 'https://image.tmdb.org/t/p/w500/qJ2tW6WMUDux911r6m7haRef0WH.jpg',
    nowShowing: true,
  },
  {
    title: 'Avatar: The Way of Water',
    duration: 192,
    genres: 'Khoa học viễn tưởng, Phiêu lưu, Hành động',
    startOffset: -24,
    endOffset: 56,
    director: 'James Cameron',
    cast: 'Sam Worthington, Zoe Saldaña, Sigourney Weaver, Stephen Lang',
    rating: GioiHanTuoi.C13,
    overview: 'Jake Sully và Neytiri dẫn gia đình lánh nạn tại vùng biển Pandora để bảo vệ các con trước hiểm họa cũ quay trở lại.',
    trailer: 'https://www.youtube.com/watch?v=d9MyW72ELq0',
    poster: 'https://image.tmdb.org/t/p/w500/t6HIqrRAclMCA60NsSmeqe9RmNV.jpg',
    nowShowing: true,
  },
  {
    title: 'Top Gun: Maverick',
    duration: 130,
    genres: 'Hành động, Tâm lý',
    startOffset: -15,
    endOffset: 46,
    director: 'Joseph Kosinski',
    cast: 'Tom Cruise, Miles Teller, Jennifer Connelly, Jon Hamm',
    rating: GioiHanTuoi.C13,
    overview: 'Sau hơn 30 năm phục vụ, phi công kỳ cựu Maverick trở lại huấn luyện thế hệ phi công trẻ cho một nhiệm vụ sinh tử.',
    trailer: 'https://www.youtube.com/watch?v=giXco2jaZ_4',
    poster: 'https://image.tmdb.org/t/p/w500/62HCnUTziyWcpDaBO2i1DX17ljH.jpg',
    nowShowing: true,
  },
  {
    title: 'A Quiet Place',
    duration: 90,
    genres: 'Kinh dị, Giật gân, Khoa học viễn tưởng',
    startOffset: -11,
    endOffset: 38,
    director: 'John Krasinski',
    cast: 'Emily Blunt, John Krasinski, Millicent Simmonds, Noah Jupe',
    rating: GioiHanTuoi.C16,
    overview: 'Trong thế giới bị quái vật săn mồi theo âm thanh chiếm lĩnh, một gia đình phải sống trong im lặng tuyệt đối để sinh tồn.',
    trailer: 'https://www.youtube.com/watch?v=WR7cc5t7tv8',
    poster: 'https://image.tmdb.org/t/p/w500/nAU74GmpUk7t5iklEp3bufwDq4n.jpg',
    nowShowing: true,
  },
  {
    title: 'Suzume',
    duration: 122,
    genres: 'Hoạt hình, Kỳ ảo, Phiêu lưu',
    startOffset: -13,
    endOffset: 54,
    director: 'Makoto Shinkai',
    cast: 'Nanoka Hara, Hokuto Matsumura, Eri Fukatsu',
    rating: GioiHanTuoi.P,
    overview: 'Cô gái 17 tuổi Suzume cùng chàng trai bí ẩn lên đường khắp Nhật Bản để khóa chặt những cánh cửa gây ra thiên tai.',
    trailer: 'https://www.youtube.com/watch?v=5pTcio2hTSw',
    poster: 'https://image.tmdb.org/t/p/w500/vIeu8WysZrTSFb2uhPViKjX9EcC.jpg',
    nowShowing: true,
  },
  {
    title: 'Kung Fu Panda 4',
    duration: 94,
    genres: 'Hoạt hình, Hài hước, Gia đình',
    startOffset: -9,
    endOffset: 62,
    director: 'Mike Mitchell',
    cast: 'Jack Black, Awkwafina, Viola Davis, Dustin Hoffman',
    rating: GioiHanTuoi.P,
    overview: 'Po phải tìm kiếm Thần Long Đại Hiệp kế nhiệm đồng thời ngăn chặn mụ phù thủy Tắc Kè Hoa đầy tham vọng.',
    trailer: 'https://www.youtube.com/watch?v=_inKs4eeHiI',
    poster: 'https://image.tmdb.org/t/p/w500/kDp1vUBnMpe8ak4rjgl3cLELqjU.jpg',
    nowShowing: true,
  },

  ...NEW_RELEASES,

  // 6 Coming-Soon Movies
  {
    title: 'The Lion King',
    duration: 118,
    genres: 'Hoạt hình, Gia đình',
    startOffset: 14,
    endOffset: 75,
    director: 'Jon Favreau',
    cast: 'Donald Glover, Beyoncé, Seth Rogen, Chiwetel Ejiofor',
    rating: GioiHanTuoi.P,
    overview: 'Hoàng tử sư tử Simba trưởng thành nơi hoang dã rồi trở về đối mặt với người chú phản bội để giành lại ngôi báu.',
    trailer: 'https://www.youtube.com/watch?v=7TavVZMewpY',
    poster: 'https://image.tmdb.org/t/p/w500/dzBtMocZuJbjLOXvrl4zGYigDzh.jpg',
    nowShowing: false,
  },
  {
    title: 'Joker',
    duration: 122,
    genres: 'Tâm lý, Tội phạm',
    startOffset: 21,
    endOffset: null,
    director: 'Todd Phillips',
    cast: 'Joaquin Phoenix, Robert De Niro, Zazie Beetz',
    rating: GioiHanTuoi.C18,
    overview: 'Arthur Fleck — người nghệ sĩ hài cô độc giữa thành phố Gotham — dần trượt dài thành biểu tượng hỗn loạn Joker.',
    trailer: 'https://www.youtube.com/watch?v=zAGVQLHvwOY',
    poster: 'https://image.tmdb.org/t/p/w500/udDclJoHjfjb8Ekgsd4FDteOkCU.jpg',
    nowShowing: false,
  },
  {
    title: 'Oppenheimer',
    duration: 180,
    genres: 'Tâm lý, Lịch sử',
    startOffset: 28,
    endOffset: 90,
    director: 'Christopher Nolan',
    cast: 'Cillian Murphy, Emily Blunt, Matt Damon, Robert Downey Jr.',
    rating: GioiHanTuoi.C18,
    overview: 'Chân dung nhà vật lý J. Robert Oppenheimer và những dằn vặt đạo đức đằng sau dự án Manhattan thay đổi lịch sử nhân loại.',
    trailer: 'https://www.youtube.com/watch?v=uYPbbksJxIg',
    poster: 'https://image.tmdb.org/t/p/w500/8Gxv8gSFCU0XGDykEGv7zR1n2ua.jpg',
    nowShowing: false,
  },
  {
    title: 'Zootopia 2',
    duration: 108,
    genres: 'Hoạt hình, Gia đình, Hài hước',
    startOffset: 35,
    endOffset: 95,
    director: 'Jared Bush, Byron Howard',
    cast: 'Ginnifer Goodwin, Jason Bateman, Ke Huy Quan',
    rating: GioiHanTuoi.P,
    overview: 'Judy Hopps và Nick Wilde tái xuất trong một vụ án mới bí ẩn làm đảo lộn toàn bộ thành phố động vật Zootopia.',
    trailer: 'https://www.youtube.com/watch?v=BjkIOU5PhyQ',
    poster: 'https://image.tmdb.org/t/p/w500/oJ7g2CifqpStmoYQyaLQgEU32qO.jpg',
    nowShowing: false,
  },
  {
    title: 'Deadpool & Wolverine',
    duration: 128,
    genres: 'Hành động, Hài hước, Khoa học viễn tưởng',
    startOffset: 18,
    endOffset: 80,
    director: 'Shawn Levy',
    cast: 'Ryan Reynolds, Hugh Jackman, Emma Corrin, Matthew Macfadyen',
    rating: GioiHanTuoi.C18,
    overview: 'Wade Wilson buộc phải hợp tác cùng một Wolverine bất đắc dĩ trong cuộc phiêu lưu đa vũ trụ để cứu lấy thế giới của mình.',
    trailer: 'https://www.youtube.com/watch?v=73_1biulkYk',
    poster: 'https://image.tmdb.org/t/p/w500/8cdWjvZQUExUUTzyp4t6EDMubfO.jpg',
    nowShowing: false,
  },
  {
    title: 'Toy Story 4',
    duration: 100,
    genres: 'Hoạt hình, Gia đình, Phiêu lưu',
    startOffset: 25,
    endOffset: 85,
    director: 'Josh Cooley',
    cast: 'Tom Hanks, Tim Allen, Annie Potts, Tony Hale',
    rating: GioiHanTuoi.P,
    overview: 'Woody cùng những người bạn đồ chơi lên đường tìm lại Forky và khám phá ý nghĩa thực sự của sự gắn bó và tự do.',
    trailer: 'https://www.youtube.com/watch?v=wmiIUN-7qhE',
    poster: 'https://image.tmdb.org/t/p/w500/w9kR8qbmQ01HwnvK4alvnQ2ca0L.jpg',
    nowShowing: false,
  },
];

const REVIEW_POOL = [
  { rating: 5, text: 'Hình ảnh mãn nhãn, âm thanh rạp IMAX rất đã. Rất đáng xem lại!' },
  { rating: 5, text: 'Cốt truyện cuốn từ đầu đến cuối, xem xong vẫn còn suy nghĩ.' },
  { rating: 4, text: 'Diễn xuất tốt, nhịp phim hợp lý, trải nghiệm đặt vé online mượt.' },
  { rating: 5, text: 'Phim gia đình ấm áp, cả nhà đi xem cuối tuần ai cũng thích.' },
  { rating: 4, text: 'Kỹ xảo đỉnh cao, vài đoạn hơi dài nhưng tổng thể rất ổn.' },
  { rating: 3, text: 'Phim xem giải trí ổn, ghế VIP ngồi thoải mái.' },
  { rating: 5, text: 'Âm nhạc tuyệt vời, xem trên màn hình lớn cảm xúc hơn hẳn.' },
  { rating: 4, text: 'Kịch bản thông minh và bất ngờ, rất hợp đi xem cùng bạn bè.' },
  { rating: 5, text: 'Đoạn cao trào quá cảm xúc, không khí trong phòng chiếu rất tuyệt.' },
  { rating: 4, text: 'Hoạt ảnh đẹp mắt, nội dung sâu sắc cả người lớn lẫn trẻ em đều hợp.' },
];

async function createManyInChunks<T>(
  items: T[],
  writer: (chunk: T[]) => Promise<unknown>,
  chunkSize = INSERT_CHUNK_SIZE,
) {
  for (let i = 0; i < items.length; i += chunkSize) {
    await writer(items.slice(i, i + chunkSize));
  }
}

const basePriceByRoom: Record<SeatMapBlueprint['key'], number> = {
  r2d: 70000,
  r3d: 75000,
  imax: 90000,
  r4dx: 95000,
};

const movieData = (m: MovieSeed): Prisma.PhimCreateInput => ({
  TenPhim: m.title,
  ThoiLuong: m.duration,
  TheLoai: m.genres,
  NgayKhoiChieu: cinemaDate(m.startOffset),
  NgayKetThuc: m.endOffset === null ? null : cinemaDate(m.endOffset),
  DaoDien: m.director,
  DienVien: m.cast,
  GioiHanTuoi: m.rating,
  NoiDung: m.overview,
  Trailer: m.trailer,
  Trailer3D: m.trailer3D ?? SAMPLE_PROJECTION,
  HinhAnh: m.poster,
  KhaDung: true,
});

async function main() {
  if (process.argv.includes('--add-releases')) {
    if (process.argv.includes('--reset') || process.argv.includes('--trailers-only')) {
      throw new Error('Chạy --add-releases riêng để bảo toàn dữ liệu hiện có.');
    }
    const { addReleases } = await import('./addReleases');
    const rooms = new Map(ROOM_BLUEPRINTS.map(room => [room.roomName, basePriceByRoom[room.key]]));
    // The older 5×6 preview uses the same two formats under these names.
    rooms.set('Phòng chiếu 01', basePriceByRoom.r2d);
    rooms.set('Phòng chiếu 02 (IMAX)', basePriceByRoom.imax);
    await addReleases(prisma, NEW_RELEASES.map(movieData), cinemaDate, showtimeClock, rooms);
    return;
  }
  // Patch only known seed rows and only blank sources. Run this before any
  // settings, account or ticket operations so it is safe to repeat.
  if (process.argv.includes('--trailers-only')) {
    if (process.argv.includes('--reset')) throw new Error('Không thể dùng --trailers-only cùng --reset.');
    const results = await prisma.$transaction(MOVIES.map(movie => prisma.phim.updateMany({
      where: {
        TenPhim: movie.title,
        Trailer: movie.trailer,
        OR: [{ Trailer3D: null }, { Trailer3D: '' }],
      },
      data: { Trailer3D: movie.trailer3D ?? SAMPLE_PROJECTION },
    })));
    console.log(`Đã bổ sung nguồn chiếu 3D cho ${results.reduce((total, row) => total + row.count, 0)} phim.`);
    return;
  }

  console.log('🌱 Bắt đầu seed dữ liệu NexCinema...');

  // Always ensure operational & gateway settings exist.
  await prisma.cauHinhVanHanh.upsert({
    where: { Id: 1 },
    update: {},
    create: { Id: 1, ThoiGianGiuGhePhut: DEFAULT_HOLD_MINUTES },
  });

  await prisma.cauHinhCongThanhToan.createMany({
    data: [
      { NhaCungCap: 'PAYOS', KichHoat: true },
      { NhaCungCap: 'VNPAY', KichHoat: true },
    ],
    skipDuplicates: true,
  });

  const taiKhoanCount = await prisma.taiKhoan.count();
  const shouldCleanup = taiKhoanCount === 0 || process.argv.includes('--reset');

  if (!shouldCleanup) {
    console.log(
      'ℹ️ Database đã có dữ liệu — bỏ qua seed lại để đảm bảo idempotent. Dùng `npm run prisma:seed -- --reset` nếu muốn nạp mới toàn bộ.',
    );
    return;
  }

  console.log('🗑️ Đang dọn dữ liệu cũ theo đúng thứ tự khóa ngoại...');
  await prisma.chiTietDatVe.deleteMany({});
  await prisma.lichSuHoanTien.deleteMany({});
  await prisma.giaoDich.deleteMany({});
  await prisma.phieuDatVe.deleteMany({});
  await prisma.gheSuatChieu.deleteMany({});
  await prisma.suatChieu.deleteMany({});
  await prisma.danhGia.deleteMany({});
  await prisma.passwordResetOtp.deleteMany({});
  await prisma.refreshToken.deleteMany({});
  await prisma.khachHang.deleteMany({});
  await prisma.taiKhoan.deleteMany({});
  await prisma.ghe.deleteMany({});
  await prisma.phongChieu.deleteMany({});
  await prisma.soDoGhe.deleteMany({});
  await prisma.loaiPhong.deleteMany({});
  await prisma.loaiGhe.deleteMany({});
  await prisma.loaiNgay.deleteMany({});
  await prisma.phim.deleteMany({});

  // ========================
  // 1. Tài khoản Admin + 8 Khách hàng
  // ========================
  const hashedPassword = await bcrypt.hash(DEFAULT_PASSWORD, SALT_ROUNDS);

  await prisma.taiKhoan.create({
    data: {
      TenDangNhap: 'admin',
      MatKhau: hashedPassword,
      HoTen: 'Quản trị viên NexCinema',
      Email: 'admin@nexcinema.vn',
      SoDienThoai: '0901000001',
      GioiTinh: true,
      NgaySinh: new Date('1990-01-01'),
      VaiTro: Role.ADMIN,
      KhaDung: true,
    },
  });

  const customers: { maTaiKhoan: string; maKhachHang: string; username: string; fullName: string }[] = [];
  for (const c of CUSTOMER_ACCOUNTS) {
    const tk = await prisma.taiKhoan.create({
      data: {
        TenDangNhap: c.username,
        MatKhau: hashedPassword,
        HoTen: c.fullName,
        Email: c.email,
        SoDienThoai: c.phone,
        GioiTinh: c.male,
        NgaySinh: new Date(c.dob),
        VaiTro: Role.CUSTOMER,
        KhaDung: true,
        KhachHang: { create: { KhaDung: true } },
      },
      include: { KhachHang: true },
    });
    customers.push({
      maTaiKhoan: tk.MaTaiKhoan,
      maKhachHang: tk.KhachHang!.MaKhachHang,
      username: tk.TenDangNhap,
      fullName: tk.HoTen,
    });
  }
  console.log(`✅ Đã tạo 1 Admin + ${customers.length} Khách hàng (mật khẩu chung: ${DEFAULT_PASSWORD})`);

  // ========================
  // 2. Loại phòng, Loại ghế, Loại ngày
  // ========================
  const roomTypes = {
    '2D Standard': await prisma.loaiPhong.create({ data: { TenLoaiPhong: '2D Standard', PhuThu: 0 } }),
    '3D Premium': await prisma.loaiPhong.create({ data: { TenLoaiPhong: '3D Premium', PhuThu: 20000 } }),
    'IMAX Ultimate': await prisma.loaiPhong.create({ data: { TenLoaiPhong: 'IMAX Ultimate', PhuThu: 50000 } }),
    '4DX Motion': await prisma.loaiPhong.create({ data: { TenLoaiPhong: '4DX Motion', PhuThu: 60000 } }),
  };

  const seatTypes = {
    standard: await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Thường', PhuThu: 0 } }),
    vip: await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'VIP', PhuThu: 15000 } }),
    couple: await prisma.loaiGhe.create({ data: { TenLoaiGhe: 'Sweetbox', PhuThu: 30000 } }),
  };

  const dayTypes = {
    weekday: await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Ngày thường', PhuThu: 0 } }),
    weekend: await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Cuối tuần', PhuThu: 15000 } }),
    holiday: await prisma.loaiNgay.create({ data: { TenLoaiNgay: 'Ngày lễ', PhuThu: 30000 } }),
  };

  // ========================
  // 3. 4 Sơ đồ ghế & 4 Phòng chiếu (lối đi giữa, VIP, ghế đôi)
  // ========================
  interface RoomRecord {
    key: SeatMapBlueprint['key'];
    maPhong: string;
    tenPhong: string;
    roomSurcharge: number;
    seats: {
      MaGhe: string;
      ViTriDay: string;
      ViTriCot: number;
      DoRongCot: number;
      SucChua: number;
      seatSurcharge: number;
      seatType: 'standard' | 'vip' | 'couple';
    }[];
  }

  const rooms: Record<SeatMapBlueprint['key'], RoomRecord> = {} as Record<SeatMapBlueprint['key'], RoomRecord>;

  for (const bp of ROOM_BLUEPRINTS) {
    const cauTruc = JSON.stringify({
      aisles: { rows: [], cols: bp.aisleCols, custom: [] },
      couples: bp.coupleRow
        ? bp.coupleStartCols.map((startCol) => ({ row: bp.coupleRow!, startCol }))
        : [],
    });

    const soDo = await prisma.soDoGhe.create({
      data: {
        TenSoDo: bp.seatMapName,
        SoHang: bp.rows,
        SoCot: bp.cols,
        CauTruc: cauTruc,
      },
    });

    const roomType = roomTypes[bp.roomTypeName];
    const phong = await prisma.phongChieu.create({
      data: {
        TenPhong: bp.roomName,
        MaLoaiPhong: roomType.MaLoaiPhong,
        MaSoDo: soDo.MaSoDo,
      },
    });

    const aisleSet = new Set(bp.aisleCols);
    const coupleStartSet = new Set(bp.coupleStartCols);
    const seatCreates: Prisma.GheCreateManyInput[] = [];

    for (let r = 1; r <= bp.rows; r += 1) {
      const rowLabel = String.fromCharCode(64 + r);
      const isCoupleRow = bp.coupleRow === r;
      const isVipRow = !isCoupleRow && r >= bp.vipStartRow;

      let c = 1;
      while (c <= bp.cols) {
        if (aisleSet.has(c)) {
          c += 1;
          continue;
        }
        if (isCoupleRow && coupleStartSet.has(c)) {
          seatCreates.push({
            ViTriDay: rowLabel,
            ViTriCot: c,
            DoRongCot: 2,
            SucChua: 2,
            MaPhong: phong.MaPhong,
            MaLoaiGhe: seatTypes.couple.MaLoaiGhe,
          });
          c += 2;
          continue;
        }
        seatCreates.push({
          ViTriDay: rowLabel,
          ViTriCot: c,
          DoRongCot: 1,
          SucChua: 1,
          MaPhong: phong.MaPhong,
          MaLoaiGhe: isVipRow ? seatTypes.vip.MaLoaiGhe : seatTypes.standard.MaLoaiGhe,
        });
        c += 1;
      }
    }

    await prisma.ghe.createMany({ data: seatCreates });
    const createdSeats = await prisma.ghe.findMany({
      where: { MaPhong: phong.MaPhong },
      orderBy: [{ ViTriDay: 'asc' }, { ViTriCot: 'asc' }],
    });

    rooms[bp.key] = {
      key: bp.key,
      maPhong: phong.MaPhong,
      tenPhong: phong.TenPhong,
      roomSurcharge: Number(roomType.PhuThu),
      seats: createdSeats.map((s) => {
        const seatType: 'standard' | 'vip' | 'couple' =
          s.MaLoaiGhe === seatTypes.couple.MaLoaiGhe
            ? 'couple'
            : s.MaLoaiGhe === seatTypes.vip.MaLoaiGhe
              ? 'vip'
              : 'standard';
        const seatSurcharge = Number(seatTypes[seatType].PhuThu);
        return {
          MaGhe: s.MaGhe,
          ViTriDay: s.ViTriDay,
          ViTriCot: s.ViTriCot,
          DoRongCot: s.DoRongCot,
          SucChua: s.SucChua,
          seatSurcharge,
          seatType,
        };
      }),
    };
  }
  const totalSeats = Object.values(rooms).reduce((sum, r) => sum + r.seats.length, 0);
  console.log(`✅ Đã tạo 4 Phòng chiếu & ${totalSeats} đơn vị ghế (có lối đi, VIP & Sweetbox)`);

  // ========================
  // 4. Phim đang chiếu và sắp chiếu
  // ========================
  const createdMovies = [];
  for (const m of MOVIES) {
    const movie = await prisma.phim.create({ data: movieData(m) });
    createdMovies.push({ ...movie, nowShowing: m.nowShowing });
  }
  const nowShowingMovies = createdMovies.filter((m) => m.nowShowing);
  console.log(`✅ Đã tạo ${createdMovies.length} phim (${nowShowingMovies.length} đang chiếu, ${createdMovies.length - nowShowingMovies.length} sắp chiếu)`);

  // ========================
  // 5. Suất chiếu động (14 ngày quá khứ + 10 ngày tới, không trùng phòng/giờ)
  // ========================
  interface ShowtimeMeta {
    maSuatChieu: string;
    dayOffset: number;
    hour: number;
    minute: number;
    roomKey: SeatMapBlueprint['key'];
    movieIndex: number;
  }

  const roomKeys: SeatMapBlueprint['key'][] = ['r2d', 'imax', 'r3d', 'r4dx'];
  const showtimePlans: Omit<ShowtimeMeta, 'maSuatChieu'>[] = [];

  // Past 14 days: 2 showtimes/day = 28 showtimes
  for (let d = -14; d <= -1; d += 1) {
    const dayIdx = d + 14;
    const slots = dayIdx % 2 === 0 ? [[13, 15], [17, 0]] : [[9, 30], [20, 45]];
    for (let s = 0; s < slots.length; s += 1) {
      const roomKey = roomKeys[(dayIdx + s) % roomKeys.length];
      const movieIndex = (dayIdx * 2 + s) % nowShowingMovies.length;
      showtimePlans.push({
        dayOffset: d,
        hour: slots[s][0],
        minute: slots[s][1],
        roomKey,
        movieIndex,
      });
    }
  }

  // The last two current titles are the new releases. Give each a matinee
  // today and a bookable slot tomorrow even if this seed runs late at night.
  const firstRelease = nowShowingMovies.length - NEW_RELEASES.length;
  NEW_RELEASES.forEach((_, index) => {
    showtimePlans.push({ dayOffset: 0, hour: 13, minute: 15, roomKey: roomKeys[index], movieIndex: firstRelease + index });
  });
  roomKeys.forEach((roomKey, idx) => {
    showtimePlans.push({ dayOffset: 0, hour: 17, minute: 0, roomKey, movieIndex: idx % nowShowingMovies.length });
    showtimePlans.push({ dayOffset: 0, hour: 20, minute: 45, roomKey, movieIndex: (idx + 4) % nowShowingMovies.length });
  });
  showtimePlans.push({ dayOffset: 0, hour: 22, minute: 45, roomKey: 'r2d', movieIndex: 8 });
  // The 20:45 IMAX showing lasts 125 minutes. Leave a cleanup interval.
  showtimePlans.push({ dayOffset: 0, hour: 23, minute: 15, roomKey: 'imax', movieIndex: 9 });

  // Days 1..9: 4 rooms × 3 non-overlapping slots/day = 108 showtimes
  // (max duration 192m + 15m buffer = 207m < 225m slot spacing)
  const slotTriples: [number, number][][] = [
    [[9, 30], [13, 15], [17, 0]],
    [[9, 30], [13, 15], [20, 45]],
    [[9, 30], [17, 0], [20, 45]],
    [[13, 15], [17, 0], [20, 45]],
  ];
  let upcomingCursor = firstRelease;
  for (let d = 1; d <= 9; d += 1) {
    roomKeys.forEach((roomKey, rIdx) => {
      const triple = slotTriples[(d + rIdx) % slotTriples.length];
      triple.forEach(([hour, minute]) => {
        const movieIndex = upcomingCursor % nowShowingMovies.length;
        upcomingCursor += 1;
        showtimePlans.push({ dayOffset: d, hour, minute, roomKey, movieIndex });
      });
    });
  }

  const createdShowtimes: ShowtimeMeta[] = [];
  const allGscData: Prisma.GheSuatChieuCreateManyInput[] = [];

  for (const plan of showtimePlans) {
    const room = rooms[plan.roomKey];
    const movie = nowShowingMovies[plan.movieIndex];
    const showDate = cinemaDate(plan.dayOffset);
    const dayType = isWeekend(showDate) ? dayTypes.weekend : dayTypes.weekday;
    const basePrice = basePriceByRoom[plan.roomKey];

    const sc = await prisma.suatChieu.create({
      data: {
        MaPhim: movie.MaPhim,
        MaPhong: room.maPhong,
        MaLoaiNgay: dayType.MaLoaiNgay,
        NgayChieu: showDate,
        GioChieu: showtimeClock(plan.hour, plan.minute),
        GiaVeGoc: basePrice,
        KhaDung: true,
      },
    });

    createdShowtimes.push({ ...plan, maSuatChieu: sc.MaSuatChieu });

    const isRoom3Future = plan.roomKey === 'r3d' && plan.dayOffset >= 0;
    for (const g of room.seats) {
      const isMaintenance =
        isRoom3Future && ((g.ViTriDay === 'A' && g.ViTriCot === 1) || (g.ViTriDay === 'B' && g.ViTriCot === 4));
      allGscData.push({
        MaSuatChieu: sc.MaSuatChieu,
        MaGhe: g.MaGhe,
        TrangThai: isMaintenance ? TrangThaiGheSuatChieu.BAO_TRI : TrangThaiGheSuatChieu.TRONG,
        GiaVe: calculateSeatPrice(
          basePrice,
          room.roomSurcharge,
          Number(dayType.PhuThu),
          g.seatSurcharge,
          g.SucChua,
        ),
      });
    }
  }

  await createManyInChunks(allGscData, (chunk) => prisma.gheSuatChieu.createMany({ data: chunk }));
  console.log(`✅ Đã tạo ${createdShowtimes.length} suất chiếu & ${allGscData.length} ghế suất chiếu (BAO_TRI tại A1, B4 phòng 3D)`);

  // ========================
  // 6. Đặt vé, Giao dịch & Hoàn tiền mẫu (không tạo khoảng trống ghế lẻ)
  // ========================
  let txSeq = 1;
  const nextExternalRef = (method: PhuongThucThanhToan): string =>
    `${method}_SEED_${String(txSeq++).padStart(4, '0')}`;

  async function pickContiguousSeats(
    maSuatChieu: string,
    count: number,
    preferType?: 'standard' | 'vip' | 'couple',
  ) {
    const seats = await prisma.gheSuatChieu.findMany({
      where: { MaSuatChieu: maSuatChieu, TrangThai: TrangThaiGheSuatChieu.TRONG },
      include: { Ghe: { include: { LoaiGhe: true } } },
    });

    const filtered = preferType
      ? seats.filter((s) => {
          const name = s.Ghe.LoaiGhe.TenLoaiGhe.toLowerCase();
          if (preferType === 'couple') return name.includes('sweetbox');
          if (preferType === 'vip') return name.includes('vip');
          return name.includes('thường');
        })
      : seats;

    const byRow = new Map<string, typeof seats>();
    for (const s of filtered) {
      const list = byRow.get(s.Ghe.ViTriDay) ?? [];
      list.push(s);
      byRow.set(s.Ghe.ViTriDay, list);
    }

    for (const [, rowSeats] of byRow.entries()) {
      rowSeats.sort((a, b) => a.Ghe.ViTriCot - b.Ghe.ViTriCot);
      const block: typeof seats = [];
      for (const s of rowSeats) {
        if (block.length === 0) {
          block.push(s);
        } else {
          const prev = block[block.length - 1];
          if (s.Ghe.ViTriCot === prev.Ghe.ViTriCot + prev.Ghe.DoRongCot) {
            block.push(s);
          } else {
            block.length = 0;
            block.push(s);
          }
        }
        if (block.length === count) return block;
      }
    }
    return filtered.slice(0, count);
  }

  async function createSeedBooking(params: {
    showtime: ShowtimeMeta;
    customer: (typeof customers)[number];
    seatCount: number;
    preferType?: 'standard' | 'vip' | 'couple';
    bookingStatus: TrangThaiPhieuDatVe;
    txStatus: TrangThaiGiaoDich;
    method: PhuongThucThanhToan;
    checkedIn?: boolean;
    checkInTime?: Date | null;
    createdAt: Date;
    expiresAt?: Date | null;
    holdAccountId?: string | null;
    keepSeatsFree?: boolean;
    refund?: {
      status: TrangThaiHoanTien;
      reason: string;
      rejectReason?: string;
      refundDate?: Date;
    };
  }) {
    const seats = await pickContiguousSeats(params.showtime.maSuatChieu, params.seatCount, params.preferType);
    if (seats.length === 0) return null;

    const total = seats.reduce((sum, s) => sum + Number(s.GiaVe), 0);

    if (!params.keepSeatsFree) {
      const seatStatus =
        params.bookingStatus === TrangThaiPhieuDatVe.CHO_THANH_TOAN
          ? TrangThaiGheSuatChieu.DANG_GIU
          : TrangThaiGheSuatChieu.DA_DAT;
      await prisma.gheSuatChieu.updateMany({
        where: { MaGheSuatChieu: { in: seats.map((s) => s.MaGheSuatChieu) } },
        data: {
          TrangThai: seatStatus,
          ThoiGianGiuGhe: params.expiresAt ?? null,
          MaTaiKhoanGiu: params.holdAccountId ?? null,
        },
      });
    }

    const booking = await prisma.phieuDatVe.create({
      data: {
        MaKhachHang: params.customer.maKhachHang,
        KenhDat: KenhDatVe.TRUC_TUYEN,
        TongTien: total,
        TrangThai: params.bookingStatus,
        HetHanLuc: params.expiresAt ?? null,
        DaCheckIn: Boolean(params.checkedIn),
        ThoiGianCheckIn: params.checkInTime ?? null,
        NgayTao: params.createdAt,
        ChiTietDatVes: {
          create: seats.map((s) => ({
            MaGheSuatChieu: s.MaGheSuatChieu,
            GiaVe: s.GiaVe,
            NgayTao: params.createdAt,
          })),
        },
      },
    });

    const tx = await prisma.giaoDich.create({
      data: {
        MaPhieuDat: booking.MaPhieuDat,
        PhuongThuc: params.method,
        SoTien: total,
        TrangThai: params.txStatus,
        MaGiaoDichNgoai: nextExternalRef(params.method),
        HetHanLuc: params.expiresAt ?? null,
        NgayGiaoDich: params.createdAt,
        NgayTao: params.createdAt,
      },
    });

    if (params.refund) {
      const accountHolder = params.customer.fullName
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .toUpperCase();
      await prisma.lichSuHoanTien.create({
        data: {
          MaGiaoDich: tx.MaGiaoDich,
          SoTienHoan: total,
          LyDo: params.refund.reason,
          LyDoTuChoi: params.refund.rejectReason ?? null,
          TrangThai: params.refund.status,
          NgayHoanTien: params.refund.refundDate ?? null,
          TenNganHang: 'Vietcombank (Ngân hàng TMCP Ngoại thương)',
          SoTaiKhoan: '0123456789',
          TenChuTaiKhoan: accountHolder,
          NgayTao: params.createdAt,
        },
      });
    }

    return booking;
  }

  // 6a. Historical revenue across past 14 days (~42 bookings)
  const pastShowtimes = createdShowtimes.filter((s) => s.dayOffset < 0);
  let pastBookingCount = 0;
  for (let i = 0; i < pastShowtimes.length; i += 1) {
    const st = pastShowtimes[i];
    const ordersInShow = i % 2 === 0 ? 2 : 1; // 14*2 + 14*1 = 42 orders
    for (let j = 0; j < ordersInShow; j += 1) {
      const cust = customers[(i + j) % customers.length];
      const method = (i + j) % 2 === 0 ? PhuongThucThanhToan.PAYOS : PhuongThucThanhToan.VNPAY;
      const seatCount = (i + j) % 3 === 0 ? 3 : 2;
      const createdAt = atDayHour(st.dayOffset, Math.max(7, st.hour - 2), 15);
      await createSeedBooking({
        showtime: st,
        customer: cust,
        seatCount,
        preferType: j === 0 ? 'vip' : 'standard',
        bookingStatus: TrangThaiPhieuDatVe.DA_THANH_TOAN,
        txStatus: TrangThaiGiaoDich.THANH_CONG,
        method,
        checkedIn: true,
        checkInTime: atDayHour(st.dayOffset, st.hour, 0),
        createdAt,
      });
      pastBookingCount += 1;
    }
  }

  // Also ensure khachhang01 has watched movie indices 0, 1, 2, 4 in the past (leaves index 4 unreviewed for UI testing).
  const cust1 = customers[0];
  const pastTargetMovies = [0, 1, 2, 4];
  for (const mIdx of pastTargetMovies) {
    const st = pastShowtimes.find((s) => s.movieIndex === mIdx);
    if (!st) continue;
    await createSeedBooking({
      showtime: st,
      customer: cust1,
      seatCount: 2,
      preferType: 'standard',
      bookingStatus: TrangThaiPhieuDatVe.DA_THANH_TOAN,
      txStatus: TrangThaiGiaoDich.THANH_CONG,
      method: PhuongThucThanhToan.PAYOS,
      checkedIn: true,
      checkInTime: atDayHour(st.dayOffset, st.hour, 0),
      createdAt: atDayHour(st.dayOffset, Math.max(7, st.hour - 3), 0),
    });
    pastBookingCount += 1;
  }

  // 6b. Showcase scenarios for khachhang01 on future showtimes (+1..+5)
  const futureShows = createdShowtimes.filter((s) => s.dayOffset >= 1 && s.dayOffset <= 5);
  const futureWithCouple = futureShows.filter((s) => s.roomKey !== 'r4dx');

  // (1) Upcoming paid (not checked-in, 2 VIP, PAYOS) — QR + eligible for refund
  await createSeedBooking({
    showtime: futureShows[0],
    customer: cust1,
    seatCount: 2,
    preferType: 'vip',
    bookingStatus: TrangThaiPhieuDatVe.DA_THANH_TOAN,
    txStatus: TrangThaiGiaoDich.THANH_CONG,
    method: PhuongThucThanhToan.PAYOS,
    createdAt: minutesAgo(120),
  });

  // (2) Upcoming paid (not checked-in, 1 Sweetbox couple seat, VNPAY) — double seat QR + calendar
  await createSeedBooking({
    showtime: futureWithCouple[2] ?? futureShows[1],
    customer: cust1,
    seatCount: 1,
    preferType: 'couple',
    bookingStatus: TrangThaiPhieuDatVe.DA_THANH_TOAN,
    txStatus: TrangThaiGiaoDich.THANH_CONG,
    method: PhuongThucThanhToan.VNPAY,
    createdAt: minutesAgo(95),
  });

  // (3) Upcoming paid & already checked in
  await createSeedBooking({
    showtime: futureShows[3],
    customer: cust1,
    seatCount: 2,
    preferType: 'standard',
    bookingStatus: TrangThaiPhieuDatVe.DA_THANH_TOAN,
    txStatus: TrangThaiGiaoDich.THANH_CONG,
    method: PhuongThucThanhToan.PAYOS,
    checkedIn: true,
    checkInTime: minutesAgo(15),
    createdAt: minutesAgo(180),
  });

  // (4) Pending payment (CHO_THANH_TOAN, held seats expiring in ~9 minutes)
  await createSeedBooking({
    showtime: futureShows[4],
    customer: cust1,
    seatCount: 2,
    preferType: 'vip',
    bookingStatus: TrangThaiPhieuDatVe.CHO_THANH_TOAN,
    txStatus: TrangThaiGiaoDich.CHO_XU_LY,
    method: PhuongThucThanhToan.VNPAY,
    createdAt: minutesAgo(1),
    expiresAt: minutesFromNow(9),
    holdAccountId: cust1.maTaiKhoan,
  });

  // (5) Pending refund review (CHO_HOAN_TIEN + CHO_XU_LY) — QR locked
  await createSeedBooking({
    showtime: futureShows[5],
    customer: cust1,
    seatCount: 2,
    preferType: 'vip',
    bookingStatus: TrangThaiPhieuDatVe.CHO_HOAN_TIEN,
    txStatus: TrangThaiGiaoDich.THANH_CONG,
    method: PhuongThucThanhToan.PAYOS,
    createdAt: minutesAgo(240),
    refund: {
      status: TrangThaiHoanTien.CHO_XU_LY,
      reason: 'Có việc đột xuất không thể tham dự suất chiếu.',
    },
  });

  // (6) Rejected refund (DA_THANH_TOAN + TU_CHOI with LyDoTuChoi) — resubmit flow
  await createSeedBooking({
    showtime: futureShows[6],
    customer: cust1,
    seatCount: 2,
    preferType: 'standard',
    bookingStatus: TrangThaiPhieuDatVe.DA_THANH_TOAN,
    txStatus: TrangThaiGiaoDich.THANH_CONG,
    method: PhuongThucThanhToan.VNPAY,
    createdAt: minutesAgo(300),
    refund: {
      status: TrangThaiHoanTien.TU_CHOI,
      reason: 'Đổi kế hoạch xem phim sang cuối tuần.',
      rejectReason: 'Thông tin số tài khoản chưa trùng khớp với tên chủ tài khoản. Vui lòng kiểm tra và gửi lại yêu cầu.',
    },
  });

  // (7) Completed refund (DA_HUY + DA_HOAN_TIEN + DA_HOAN), seats kept TRONG
  await createSeedBooking({
    showtime: futureShows[7],
    customer: cust1,
    seatCount: 2,
    preferType: 'standard',
    bookingStatus: TrangThaiPhieuDatVe.DA_HUY,
    txStatus: TrangThaiGiaoDich.DA_HOAN_TIEN,
    method: PhuongThucThanhToan.PAYOS,
    createdAt: atDayHour(-1, 10, 0),
    keepSeatsFree: true,
    refund: {
      status: TrangThaiHoanTien.DA_HOAN,
      reason: 'Đặt nhầm ngày chiếu, nhờ rạp hỗ trợ hoàn tiền.',
      refundDate: cinemaDate(0),
    },
  });

  // 6c. Extra Admin queue rows (pending refunds + expired/failed transactions)
  await createSeedBooking({
    showtime: futureShows[8],
    customer: customers[1],
    seatCount: 2,
    preferType: 'vip',
    bookingStatus: TrangThaiPhieuDatVe.CHO_HOAN_TIEN,
    txStatus: TrangThaiGiaoDich.THANH_CONG,
    method: PhuongThucThanhToan.VNPAY,
    createdAt: minutesAgo(90),
    refund: {
      status: TrangThaiHoanTien.CHO_XU_LY,
      reason: 'Mua nhầm loại phòng chiếu 3D.',
    },
  });
  await createSeedBooking({
    showtime: futureShows[9],
    customer: customers[2],
    seatCount: 2,
    preferType: 'standard',
    bookingStatus: TrangThaiPhieuDatVe.CHO_HOAN_TIEN,
    txStatus: TrangThaiGiaoDich.THANH_CONG,
    method: PhuongThucThanhToan.PAYOS,
    createdAt: minutesAgo(60),
    refund: {
      status: TrangThaiHoanTien.CHO_XU_LY,
      reason: 'Thành viên trong nhóm bận lịch đột xuất.',
    },
  });
  await createSeedBooking({
    showtime: futureShows[10],
    customer: customers[3],
    seatCount: 2,
    preferType: 'standard',
    bookingStatus: TrangThaiPhieuDatVe.HET_HAN,
    txStatus: TrangThaiGiaoDich.THAT_BAI,
    method: PhuongThucThanhToan.PAYOS,
    createdAt: minutesAgo(150),
    keepSeatsFree: true,
  });
  await createSeedBooking({
    showtime: futureShows[11],
    customer: customers[4],
    seatCount: 2,
    preferType: 'vip',
    bookingStatus: TrangThaiPhieuDatVe.HET_HAN,
    txStatus: TrangThaiGiaoDich.THAT_BAI,
    method: PhuongThucThanhToan.VNPAY,
    createdAt: minutesAgo(200),
    keepSeatsFree: true,
  });

  console.log(`✅ Đã tạo ${pastBookingCount + 11} phiếu đặt vé kèm Giao dịch & Hoàn tiền mẫu`);

  // ========================
  // 7. Đánh giá phim (chừa lại Inside Out 2 cho khachhang01 tự test viết đánh giá)
  // ========================
  const reviewsToCreate: Prisma.DanhGiaCreateManyInput[] = [];
  for (let mIdx = 0; mIdx < nowShowingMovies.length; mIdx += 1) {
    const movie = nowShowingMovies[mIdx];
    const reviewers = mIdx === 4 ? [1, 2, 3] : mIdx < 6 ? [0, 1, 2] : [3, 4];
    reviewers.forEach((cIdx, rIdx) => {
      const template = REVIEW_POOL[(mIdx * 3 + rIdx) % REVIEW_POOL.length];
      reviewsToCreate.push({
        MaKhachHang: customers[cIdx].maKhachHang,
        MaPhim: movie.MaPhim,
        SoSao: template.rating,
        BinhLuan: template.text,
        NgayTao: atDayHour(-((mIdx + rIdx) % 10 + 1), 19, 30),
      });
    });
  }
  await prisma.danhGia.createMany({ data: reviewsToCreate });
  console.log(`✅ Đã tạo ${reviewsToCreate.length} đánh giá phim`);

  console.log('\n✨ Seed dữ liệu NexCinema hoàn tất!');
  console.log(`   Admin     : admin       | ${DEFAULT_PASSWORD}`);
  console.log(`   Khách hàng: khachhang01 .. khachhang08 | ${DEFAULT_PASSWORD}`);
}

main()
  .catch((error) => {
    console.error('❌ Lỗi seed dữ liệu:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
