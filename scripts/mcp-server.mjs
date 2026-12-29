import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod-mcp';

const apiBase = new URL(process.env.NEX_MCP_API_BASE_URL ?? 'http://127.0.0.1:5000/api/v1');
if (!['http:', 'https:'].includes(apiBase.protocol) || apiBase.username || apiBase.password ||
    apiBase.search || apiBase.hash) {
  throw new Error('NEX_MCP_API_BASE_URL must be an HTTP(S) API URL without credentials, a query, or a fragment.');
}
apiBase.pathname = apiBase.pathname.replace(/\/*$/, '/');

const readOnly = { readOnlyHint: true };
const movieGuide = z.object({
  from: z.string(),
  through: z.string().optional(),
  count: z.number().int().nonnegative(),
  movies: z.array(z.object({
    title: z.string(),
    genres: z.string(),
    rating: z.string(),
    minutes: z.number(),
    releaseDate: z.string().optional(),
  })),
});
const ticketOffer = z.object({
  title: z.string(),
  date: z.string(),
  time: z.string(),
  endsAt: z.string(),
  room: z.string(),
  format: z.string(),
  totalVND: z.number(),
  remaining: z.number(),
  seats: z.array(z.string()),
  partySize: z.number(),
});
const ticketSearch = z.object({ message: z.string(), offers: z.array(ticketOffer) });
const planResponse = z.object({
  message: z.string(),
  offers: z.array(z.object({
    movie: z.object({ title: z.string() }),
    date: z.string(),
    time: z.string(),
    endsAt: z.string(),
    room: z.string(),
    format: z.string(),
    total: z.number(),
    remaining: z.number(),
    seats: z.array(z.object({ label: z.string(), capacity: z.number() })),
  })),
});

class CinemaApiError extends Error {}

async function request(path, { params, body, signal }) {
  const url = new URL(path, apiBase);
  if (params) url.search = new URLSearchParams(params).toString();
  const deadline = AbortSignal.timeout(8000);
  const headers = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  });
  if (response.status === 429) throw new CinemaApiError('NexCinema đang giới hạn lượt tra cứu. Thử lại sau.');
  if (!response.ok) throw new CinemaApiError('API NexCinema trả về HTTP ' + response.status + '.');
  return (await response.json()).data;
}

async function result(read) {
  try {
    const data = await read();
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
  } catch (error) {
    // Error details from fetch and schema validation can include private configuration.
    const message = error instanceof CinemaApiError
      ? error.message
      : 'Không đọc được dữ liệu rạp. Kiểm tra backend NexCinema và NEX_MCP_API_BASE_URL.';
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
}

function buildServer() {
  const server = new McpServer({ name: 'nexcinema', version: '1.0.0' });
  server.registerTool('list_movies', {
    title: 'Danh mục phim NexCinema',
    description: 'Tra phim theo lịch chiếu của rạp hoặc xem phim sắp chiếu.',
    annotations: readOnly,
    inputSchema: z.strictObject({
      day: z.enum(['today', 'tomorrow', 'upcoming', 'coming_soon']).default('upcoming'),
    }),
    outputSchema: movieGuide,
  }, ({ day }, { signal }) => result(async () =>
    movieGuide.parse(await request('assistant/movies', { params: { day }, signal }))));

  server.registerTool('find_tickets', {
    title: 'Tra suất chiếu và ghế trống',
    description: 'Tìm suất, ghế gợi ý và tổng giá VND cho yêu cầu tiếng Việt. Giá và ghế trống có thể thay đổi.',
    annotations: readOnly,
    inputSchema: z.strictObject({
      message: z.string().trim().min(1).max(320).describe('Ví dụ Hai vé ghế giữa tối mai'),
      period: z.enum(['morning', 'afternoon', 'evening', 'unspecified']).optional(),
    }),
    outputSchema: ticketSearch,
  }, ({ message, period }, { signal }) => result(async () => {
    const plan = planResponse.parse(await request('assistant/plan', {
      body: { message, period, narrate: false }, signal,
    }));
    return {
      message: plan.message,
      offers: plan.offers.map(({ movie, seats, total, ...details }) => ({
        ...details, title: movie.title, totalVND: total,
        seats: seats.map(seat => seat.label),
        partySize: seats.reduce((sum, seat) => sum + seat.capacity, 0),
      })),
    };
  }));
  return server;
}

serveStdio(buildServer, {
  onerror: () => console.error('NexCinema MCP gặp lỗi kết nối stdio.'),
});
