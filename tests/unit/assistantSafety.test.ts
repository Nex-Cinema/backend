import express from 'express';
import request from 'supertest';
import router from '../../src/modules/booking/assistant/routes';
import { trustedProxies } from '../../src/config/trustedProxies';
import { assistantRequest } from '../../src/modules/booking/assistant/upstream';
import { transcribe } from '../../src/modules/booking/assistant/inference';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  jest.restoreAllMocks();
});

test('an unreadable preview key disables preview without preventing API startup', () => {
  process.env.BIND_HOST = '127.0.0.1';
  process.env.NEX_PREVIEW_VOICE_KEY_FILE = __filename + '.missing';
  jest.isolateModules(() => {
    const { privatePreview } = require('../../src/modules/booking/assistant/preview');
    expect(privatePreview({ socket: { remoteAddress: '127.0.0.1' }, get: () => 'a'.repeat(64) })).toBe(false);
  });
});

test('only configured proxy networks can supply the client address', async () => {
  const server = express();
  server.get('/', (req, res) => res.send(req.ip));
  const viewer = '192.0.2.7';
  const read = () => request(server).get('/').set('X-Forwarded-For', viewer + ', 198.51.100.12');
  server.set('trust proxy', trustedProxies(undefined));
  expect((await read()).text).toMatch(/127\.0\.0\.1$/);
  server.set('trust proxy', trustedProxies('127.0.0.1'));
  expect((await read()).text).toBe('198.51.100.12');
  server.set('trust proxy', trustedProxies('127.0.0.1, 198.51.100.0/24, ::1'));
  expect((await read()).text).toBe(viewer);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  for (const setting of ['true', '1', '0.0.0.0/0', '::/0', '192.0.2.1/33', '::1/129', '127.0.0.1,invalid']) {
    expect(trustedProxies(setting)).toBe(false);
  }
});

test.each([400, 401, 429])('upstream %i logs only the static operation and status', async status => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const remote = jest.spyOn(globalThis, 'fetch');
  for (const route of ['chat', 'realtime'] as const) {
    remote.mockResolvedValueOnce(new Response('private response', { status }));
    await expect(assistantRequest(route, 'https://example.invalid', {
      method: 'POST', headers: { Authorization: 'private token' }, body: 'private input',
    })).rejects.toThrow('Assistant service unavailable');
    expect(warn.mock.calls).toEqual([['nex-upstream', { route, status }]]);
    warn.mockClear();
  }
});

test('concurrent speech is bounded and the next request can run after a worker error', async () => {
  process.env.NEX_LOCAL_AI_PORT = '5049';
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const remote = jest.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async () => { await wait; throw new Error('private error'); })
    .mockResolvedValueOnce(new Response('thử lại'));
  const first = transcribe(Buffer.alloc(6400));
  await expect(transcribe(Buffer.alloc(6400))).rejects.toMatchObject({ statusCode: 503 });
  expect(remote).toHaveBeenCalledTimes(1);
  release();
  await expect(first).rejects.toMatchObject({ statusCode: 503 });
  await expect(transcribe(Buffer.alloc(6400))).resolves.toBe('thử lại');
});
test('listening and narration have separate budgets and text remains available', async () => {
  const server = express();
  server.set('trust proxy', trustedProxies('127.0.0.1'));
  server.use(express.json(), router);
  process.env.NEX_LOCAL_AI_PORT = '5049';
  const remote = jest.spyOn(globalThis, 'fetch').mockImplementation(async url =>
    new Response(String(url).endsWith('/speak') ? 'RIFFaudio' : 'hello'));
  const listen = (ip: string) => request(server).post('/listen').set('X-Forwarded-For', ip)
    .type('application/octet-stream').send(Buffer.alloc(6400));
  const plan = (narrate: boolean) => request(server).post('/plan').set('X-Forwarded-For', '192.0.2.1')
    .send({ message: 'chào', narrate });
  for (let i = 0; i < 10; i++) {
    await listen('192.0.2.1').expect(200);
    expect((await plan(true).expect(200)).body.data.audio).toBeTruthy();
  }
  await listen('192.0.2.1').expect(429).expect('Retry-After', /\d+/);
  expect((await plan(true).expect(200)).body.data.audio).toBeUndefined();
  expect((await plan(false).expect(200)).body.data.message).toBeTruthy();
  expect(remote).toHaveBeenCalledTimes(20);
  await listen('192.0.2.2').expect(200);
});
