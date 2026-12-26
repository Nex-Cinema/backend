import { z } from 'zod';
import { planSchema, type PlanInput } from './contract';
import { chatbotInstructions, textChatTools } from './conversation';
import {
  fetchCinemaGuideWithCards,
  getCinemaPoliciesForChat,
  getMovieDetailForChat,
  sanitizeUntrustedText,
  type ChatCard,
} from './chatbotTools';
import {
  getMyAccountSummaryReadOnly,
  getMyBookingsReadOnly,
  type BookingFilter,
} from './userReadTools';
import { nonTicketTurn, planVisit } from './planner';
import { readGenre } from './interpret';
import { corrected, subjectWords } from './movies';
import { realtimeEnabled } from './realtime';
import { AppError } from '../../../utils/errors';
import { assistantRequest } from './upstream';

const chatMessage = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(1200),
}).strict();

export const chatSchema = z.object({
  input: planSchema.refine(input => input.message && !input.narrate),
  context: z.object({
    history: z.array(chatMessage).max(16),
    film: z.string().max(200).optional(),
    date: z.string().date().optional(),
    time: z.string().regex(/^\d\d:\d\d$/).optional(),
  }).strict(),
}).strict();

type Chat = z.infer<typeof chatSchema>;
type Lookup = Awaited<ReturnType<typeof planVisit>>;

const outputItemSchema = z.union([
  z.object({
    type: z.literal('message'),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
  }).passthrough(),
  z.object({
    type: z.literal('function_call'),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string().max(4096),
  }).passthrough(),
  z.object({ type: z.literal('reasoning') }).passthrough(),
  z.object({ type: z.string() }).passthrough(),
]);

const outputSchema = z.object({
  output: z.array(outputItemSchema),
});

/**
 * Keep safe Markdown (**bold**, *italic*, lists, newlines) while stripping raw
 * HTML tags, control chars, and dangerous URL schemes from model output.
 */
const sanitizeAssistantReply = (raw: string): string => raw
  .replace(/<[^>]*>/g, '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  .replace(/\[([^\]]+)\]\(\s*(?:javascript|data|vbscript):[^)]*\)/gi, '$1')
  .trim()
  .slice(0, 1600);

const answer = (response: z.infer<typeof outputSchema>) => {
  const joined = response.output
    .flatMap(item => item.type === 'message' && Array.isArray(item.content)
      ? item.content
          .filter(part => part.type === 'output_text' && typeof part.text === 'string')
          .map(part => part.text as string)
      : [])
    .join('\n')
    .trim();
  return sanitizeAssistantReply(joined);
};

// Keep all account data, internal IDs and seating geometry out of model context.
export const publicFacts = (result: Lookup) => ({
  ...(result.offers.length ? {} : { explanation: result.message }),
  ...('alternatives' in result && { alternatives: result.alternatives?.map(({ label, detail }) => ({ label, detail })) }),
  offers: result.offers.map(({ movie, date, time, endsAt, room, total, remaining, seats, format }) => ({
    title: sanitizeUntrustedText(movie.title, 120),
    genre: sanitizeUntrustedText(movie.genres, 100),
    minutes: movie.duration,
    rating: movie.rating,
    date,
    time,
    endsAt,
    room: sanitizeUntrustedText(room, 60),
    format,
    totalVND: total,
    remaining,
    seats: seats.map(s => s.label),
    partySize: seats.reduce((n, s) => n + s.capacity, 0),
  })),
});

const wrapUntrusted = (label: string, payload: unknown) =>
  `<untrusted_data source="${label}">\n${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n</untrusted_data>`;

const askModel = async (input: object[], isCustomer: boolean, tools: boolean, signal: AbortSignal) => {
  const response = await assistantRequest('chat', 'https://api.openai.com/v1/responses', {
    method: 'POST', redirect: 'error', signal,
    headers: { Authorization: `Bearer ${process.env.NEX_REALTIME_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.NEX_CHAT_MODEL || 'gpt-5.4-mini',
      store: false,
      text: { verbosity: 'medium' },
      instructions: chatbotInstructions(isCustomer),
      input,
      max_output_tokens: 750,
      parallel_tool_calls: false,
      tools: tools ? textChatTools(isCustomer).map(tool => ({ ...tool, strict: true })) : [],
    }),
  });
  return outputSchema.parse(await response.json());
};

const reply = (message: string, input: PlanInput, cards?: ChatCard[]) => ({
  replyOnly: true as const,
  message,
  preferences: input.preferences,
  offers: [],
  ...(cards?.length ? { cards } : {}),
});

// A short correction to an existing ticket search is already a complete
// read request. Keep the old title out of both the query and the answer.
const correctedGenre = (input: PlanInput) => {
  if (!input.choices.length && !input.focus && !input.preferences.movieId && !input.preferences.similarTo) return;
  const words = subjectWords(input.message);
  const { positive } = readGenre(words);
  if (!positive || /\b(so sanh|co phai|giong|tuong tu|tai sao|vi sao|noi dung|ket phim|hay hon|hoac)\b/.test(words)) return;
  const before = positive.before.trim();
  const direct = !before || before.split(' ').every(word => /^(a|o|u|uh|tim|goi|y|minh|toi|muon|xem|phim|the|loai)$/.test(word));
  const tail = positive.after.replace(/^(?:chu )?(?:khong phai|thay vi) .+$/, '');
  if (tail && !tail.split(' ').every(word =>
    /^(co|ma|chu|nhe|nha|nhi|di|a|day|do|ay|thoi|cho|ca|gia|dinh|tre|em|thieu|be|nho|vao|ngay|mai|hom|nay|sang|chieu|toi)$/.test(word))) return;
  if (direct || corrected(before) || /\b(?:khong phai|thay vi|dung nhac|doi sang|chuyen sang)\b/.test(words)) return positive.genre;
  return undefined;
};

type ChatCaller = { maTaiKhoan?: string; isCustomer?: boolean };

// One optional, whitelisted read-only tool call and at most two completions.
// Never mutates DB state or exposes PII/internal IDs/QR codes to the LLM.
export const chat = async ({ input, context }: Chat, abort: AbortSignal, caller: ChatCaller = {}) => {
  if (!realtimeEnabled()) throw new AppError('Chưa kết nối được với Nex AI.', 503);
  const isCustomer = Boolean(caller.isCustomer && caller.maTaiKhoan);
  const signal = AbortSignal.any([abort, AbortSignal.timeout(14_000)]);
  const turns: object[] = context.history.map(({ role, text }) => ({
    role,
    content: role === 'user' ? sanitizeUntrustedText(text, 1200) : text,
  }));
  if (context.film) {
    turns.push({
      role: 'user',
      content: wrapUntrusted('viewing_context', {
        title: sanitizeUntrustedText(context.film, 160),
        date: context.date,
        time: context.time,
      }),
    });
  }
  turns.push({ role: 'user', content: input.message });

  let plan: Lookup | undefined;
  let cards: ChatCard[] = [];
  let stage: 'correction' | 'first_call' | 'tool_exec' | 'follow_call' = 'first_call';

  try {
    const genre = correctedGenre(input);
    if (genre) {
      stage = 'correction';
      plan = await planVisit({ ...input, choices: [], focus: undefined });
      if (plan.preferences.genre === genre) {
        const result = await askModel(
          [{
            role: 'user',
            content: 'Mình muốn xem phim ' + genre.toLowerCase() + '. Gợi ý theo kết quả rạp mới nhất, chỉ nói về thể loại này.\n' +
              wrapUntrusted('tool_output', publicFacts(plan)),
          }],
          isCustomer,
          false,
          signal,
        );
        const text = answer(result);
        return text ? { ...plan, message: text } : plan;
      }
      plan = undefined;
    }

    stage = 'first_call';
    const first = await askModel(turns, isCustomer, true, signal);
    const call = first.output.find(
      (item): item is Extract<z.infer<typeof outputItemSchema>, { type: 'function_call' }> =>
        item.type === 'function_call',
    );
    if (!call) {
      const text = answer(first);
      if (text) return reply(text, input);
      throw new Error('empty message');
    }

    stage = 'tool_exec';
    const args = JSON.parse(call.arguments || '{}');
    let data: unknown;

    if (call.name === 'list_movies') {
      const day = z.enum(['today', 'tomorrow', 'upcoming', 'coming_soon']).parse(args?.day);
      const genreArg = typeof args?.genre === 'string' ? sanitizeUntrustedText(args.genre, 60) : '';
      const guide = await fetchCinemaGuideWithCards(day, genreArg || undefined);
      data = guide.llmData;
      cards = guide.cards;
    } else if (call.name === 'get_movie_detail') {
      const title = z.string().min(1).max(160).parse(args?.title);
      const detail = await getMovieDetailForChat(title);
      data = detail.llmData;
      cards = detail.cards;
    } else if (call.name === 'get_cinema_policies') {
      data = await getCinemaPoliciesForChat();
    } else if (call.name === 'get_my_bookings') {
      if (!isCustomer || !caller.maTaiKhoan) {
        data = { authRequired: true, message: 'Người dùng cần đăng nhập tài khoản khách hàng để xem vé cá nhân.' };
      } else {
        const parsedArgs = z.object({
          filter: z.enum(['latest_paid', 'upcoming', 'pending', 'completed', 'cancelled', 'refunds', 'all']).default('all'),
          movieTitle: z.string().max(120).optional().default(''),
        }).strict().safeParse(args);
        if (!parsedArgs.success) {
          throw new Error('invalid booking tool args');
        }
        const filter: BookingFilter = parsedArgs.data.filter;
        const movieTitle = sanitizeUntrustedText(parsedArgs.data.movieTitle, 120) || undefined;
        // maTaiKhoan comes exclusively from the verified JWT, never from LLM args.
        const bookings = await getMyBookingsReadOnly(caller.maTaiKhoan, filter, movieTitle);
        data = bookings.llmData;
        cards = bookings.cards;
      }
    } else if (call.name === 'get_my_account_summary') {
      if (!isCustomer || !caller.maTaiKhoan) {
        data = { authRequired: true, message: 'Người dùng cần đăng nhập tài khoản khách hàng để xem thông tin tài khoản.' };
      } else if (args && typeof args === 'object' && Object.keys(args).length > 0) {
        throw new Error('invalid summary tool args');
      } else {
        // Zero parameters accepted; strictly scoped to verified JWT owner.
        data = await getMyAccountSummaryReadOnly(caller.maTaiKhoan);
      }
    } else if (call.name === 'find_tickets') {
      const message = String(args?.message ?? '').trim().slice(0, 320);
      const period = z.enum(['morning', 'afternoon', 'evening', 'unspecified']).optional().catch(undefined).parse(args?.period);
      const query = planSchema.parse({ ...input, message, period });
      if (!query.message) throw new Error('missing search');
      plan = await planVisit(query);
      data = publicFacts(plan);
    } else {
      throw new Error('unknown tool');
    }

    // Preserve reasoning + original function_call items for stateless Responses API (`store: false`).
    const carryItems = first.output.filter(item => item.type === 'reasoning' || item.type === 'function_call');
    stage = 'follow_call';
    const follow = await askModel(
      [
        ...turns,
        ...carryItems,
        {
          type: 'function_call_output',
          call_id: call.call_id,
          output: wrapUntrusted('tool_output', data),
        },
      ],
      isCustomer,
      false,
      signal,
    );
    const text = answer(follow);
    if (text) {
      return plan
        ? { ...plan, message: text, ...(cards.length ? { cards } : {}) }
        : reply(text, input, cards);
    }
  } catch (error) {
    abort.throwIfAborted();
    const kind = error instanceof z.ZodError ? 'schema' : error instanceof SyntaxError ? 'json' : error instanceof Error ? error.name : 'unknown';
    // Log only structured diagnostic metadata — never user text, keys, or response bodies.
    console.warn('nex-chat-error', { stage, kind });
  }

  if (plan) return plan;
  const local = nonTicketTurn(input);
  if (local?.message) return local;
  throw new AppError('Mình bị mất một nhịp. Bạn thử gửi lại nhé.', 503);
};
