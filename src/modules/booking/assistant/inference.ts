import { z } from 'zod';
import { AppError } from '../../../utils/errors';
import type { TicketShow } from '../../showtime';
import { normalize } from './contract';

const unavailable = () => new AppError('Tạm thời không nhận được giọng nói. Bạn có thể nhập yêu cầu bên dưới.', 503);

// Explicit opt-in. Only a loopback port is configurable. Never use credentials
// from the developer's ambient environment for a public endpoint.
const local = async (path: string, body: string | Buffer | undefined, timeout: number) => {
  const port = Number(process.env.NEX_LOCAL_AI_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw unavailable();
  const response = await fetch(`http://127.0.0.1:${port}/${path}`, {
    method: body ? 'POST' : 'GET', body, signal: AbortSignal.timeout(timeout), redirect: 'error',
  });
  if (!response.ok) throw unavailable();
  return response;
};

export const localReady = () => local('health', undefined, 700).then(() => true, () => false);

// The optional local worker serializes each model independently. Keep excess
// calls out of its thread pool, including across different source IPs.
const busy = new Set<string>();
async function withWorker<T>(model: 'listen' | 'speak' | 'rank', task: () => Promise<T>) {
  if (busy.has(model)) throw unavailable();
  busy.add(model);
  try {
    return await task();
  } finally {
    busy.delete(model);
  }
}

export const transcribe = async (audio: Buffer) => {
  try {
    return await withWorker('listen', async () => {
      const response = await local('listen', audio, 15_000);
      return (await response.text()).trim().slice(0, 320);
    });
  } catch {
    throw unavailable();
  }
};

export const narrate = async (message: string) => {
  try {
    return await withWorker('speak', async () => {
      const response = await local('speak', message.slice(0, 280), 4500);
      const wav = Buffer.from(await response.arrayBuffer());
      return wav.toString('ascii', 0, 4) === 'RIFF' ? wav.toString('base64') : null;
    });
  } catch {
    // Never lose a valid seat match to a voice output failure.
    return null;
  }
};

const describe = (movie: TicketShow['movie']) =>
  [movie.title, movie.genres, movie.overview?.replace(/<[^>]*>/g, ' '), movie.director, movie.cast]
    .filter(Boolean).join('. ').slice(0, 600);

const stop = new Set('toi minh muon phim tim cho xem mot nao ve nhu la co hay nhung voi khong gi day movie about any the a'.split(' '));

export const relevance = async (query: string, shows: TicketShow[]) => {
  const movies = [...new Map(shows.map(({ movie }) => [movie.id, movie])).values()].slice(0, 100);
  const descriptions = movies.map(describe);
  const tokens = [...new Set(normalize(query).split(' ').filter(t => !stop.has(t) && t.length > 1))];
  const scores = new Map<string, number>();
  let semantic = false;
  let similarities: number[] = [];
  if (movies.length) {
    try {
      similarities = await withWorker('rank', async () => {
        const response = await local('rank', JSON.stringify({ query, movies: descriptions }), 2500);
        return z.array(z.number().finite()).length(movies.length).parse(await response.json());
      });
      semantic = true;
    } catch {
      // Catalog word overlap is also available without a running ML worker.
    }
  }
  movies.forEach((movie, index) => {
    const text = ` ${normalize(descriptions[index])} `;
    const overlap = tokens.filter(token => text.includes(` ${token} `)).length / Math.max(tokens.length, 1);
    scores.set(movie.id, overlap * 0.65 + (similarities[index] || 0));
  });
  return { scores, semantic };
};
