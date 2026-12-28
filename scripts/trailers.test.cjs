const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, writeFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { downloadURL, probe } = require('./trailer-media.cjs');
const { execute, movieKey, processMovie } = require('./trailers.cjs');

const clip = {
  MaPhim: 'local-film', TenPhim: 'Fixture', Trailer: 'https://youtu.be/Video-ID_01',
  Trailer3D: '/trailers/nex-orbit.mp4',
};
const path = '/trailers/nex-Video-ID_01.mp4';
const quiet = () => {};
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'nex-trailer-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function catalog(movie) {
  return { phim: {
    findMany: async () => [{ ...movie }],
    async updateMany({ where, data }) {
      assert.deepEqual(Object.keys(data), ['Trailer3D']);
      assert.deepEqual(Object.keys(where).sort(), ['MaPhim', 'Trailer', 'Trailer3D']);
      if (!Object.entries(where).every(([k, v]) => movie[k] === v)) return { count: 0 };
      Object.assign(movie, data);
      return { count: 1 };
    },
  } };
}

test('stable file identity and direct download URLs only', () => {
  for (const Trailer of [clip.Trailer, 'https://www.youtube.com/watch?v=Video-ID_01&t=31',
    'https://www.youtube-nocookie.com/embed/Video-ID_01']) {
    assert.equal(movieKey({ ...clip, Trailer }), 'Video-ID_01');
    assert.throws(() => downloadURL(Trailer), /YouTube/);
  }
  assert.equal(movieKey({ ...clip, Trailer: null }), 'movie-local-film');
  for (const source of ['http://example.com/a.mp4', 'https://user:pw@example.com/a', 'file:///path', 'https://i.googlevideo.com/a']) {
    assert.throws(() => downloadURL(source));
  }
});

test('empty manifests, dry runs and existing admin links perform no write', async t => {
  const dir = await scratch(t);
  const row = { ...clip };
  const db = catalog(row);
  const manifest = join(dir, 'private.json');
  await execute(db, ['init', '--dir', dir, '--manifest', manifest], quiet);
  const sources = JSON.parse(await readFile(manifest, 'utf8'));
  assert.deepEqual(sources, [{ id: 'Video-ID_01', title: 'Fixture', source: '' }]);
  await execute(db, ['import', '--dir', dir, '--manifest', manifest], quiet);
  await execute(db, ['import', row.MaPhim, 'https://example.com/video.mov', '--dry-run', '--dir', dir], quiet);
  assert.deepEqual(row, clip);
  row.Trailer3D = 'https://example.com/existing.mp4';
  await execute(db, ['import', 'Video-ID_01', 'no-such-file', '--dir', dir], quiet);
  assert.equal(row.Trailer3D, 'https://example.com/existing.mp4');
  assert.deepEqual(await readdir(dir), ['private.json']);
});

test('convert a direct WebM response, keep audio, migrate to a new UUID and retry offline', async t => {
  const dir = await scratch(t);
  const source = join(dir, 'fixture.webm');
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', '-c:v', 'libvpx-vp9', '-speed', '6',
    '-c:a', 'libopus', source]);
  const row = { ...clip };
  let calls = 0;
  const request = async () => {
    calls++;
    return new Response(await readFile(source), { headers: { 'content-type': 'video/webm' } });
  };
  const opts = { dir, source: 'https://media.example/authorized?signature=private', request };
  const db = catalog(row);
  await processMovie(db, row, opts);
  assert.equal(row.Trailer3D, path);
  assert.equal(row.Trailer, clip.Trailer);
  const output = join(dir, 'nex-Video-ID_01.mp4');
  assert.equal((await probe(output, true)).audio, 'aac');
  const data = await readFile(output);
  assert(data.indexOf('moov') > 0 && data.indexOf('moov') < data.indexOf('mdat'));
  await processMovie(db, row, opts);
  assert.equal(calls, 1);
  const migrated = { ...clip, MaPhim: 'other-uuid', Trailer3D: null };
  await execute(catalog(migrated), ['sync', '--dir', dir, '--dry-run'], quiet);
  assert.equal(migrated.Trailer3D, null);
  await execute(catalog(migrated), ['sync', '--dir', dir], quiet);
  assert.equal(migrated.Trailer3D, path);
  assert.equal(migrated.Trailer, clip.Trailer);
  const updated = { ...clip, Trailer3D: '/trailers/editor.mp4' };
  await assert.rejects(processMovie(catalog(updated), clip, opts), /Movie changed/);
  assert.equal(updated.Trailer3D, '/trailers/editor.mp4');
});

test('failures never link HTML, a redirect to a player, or a broken file', async t => {
  const dir = await scratch(t);
  const movie = { ...clip };
  const db = catalog(movie);
  for (const response of [new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    Response.redirect(clip.Trailer), new Response('invalid video')]) {
    await assert.rejects(processMovie(db, movie, {
      source: 'https://media.example/asset', dir, request: async () => response,
    }));
    assert.deepEqual(await readdir(dir), []);
  }
  await writeFile(join(dir, 'nex-Video-ID_01.mp4'), 'broken');
  await assert.rejects(execute(db, ['sync', '--dir', dir], quiet));
  assert.deepEqual(movie, clip);
});

test('import-missing reads the DB, reuses verified files and restores a missing linked file', async t => {
  const dir = await scratch(t);
  const movie = { ...clip };
  const db = catalog(movie);
  const messages = [];
  await execute(db, ['import-missing', '--dry-run', '--dir', dir], message => messages.push(message));
  assert(messages.some(message => /would fetch Video-ID_01 → \/trailers\/nex-Video-ID_01\.mp4/.test(message)));
  assert.deepEqual(await readdir(dir), []);
  const original = join(dir, 'original.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=blue:size=160x90:rate=12',
    '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.1:duration=1',
    '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', original]);
  const { youtubeVideo } = require('./youtube-video.cjs');
  let requests = 0;
  const fake = async (program, args) => {
    requests++;
    assert.equal(program, 'yt-dlp');
    assert.equal(args.at(-1), 'https://www.youtube.com/watch?v=Video-ID_01');
    assert.match(args[args.indexOf('--format') + 1], /\+bestaudio/);
    assert(args.includes('--js-runtimes') && args.includes('--ignore-config') && args.includes('--no-playlist'));
    const target = args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp4');
    await writeFile(target, await readFile(original));
    return { stdout: `Video-ID_01\tmp4a.40.2\t1\t${target}` };
  };
  const opts = { dir, fromDB: true, fetchVideo: (id, output) => youtubeVideo(id, output, fake) };
  assert.equal(await processMovie(db, movie, opts), 'linked ' + path);
  assert.equal(movie.Trailer3D, path);
  assert.equal(movie.Trailer, clip.Trailer);
  assert.equal((await probe(join(dir, 'nex-Video-ID_01.mp4'), true)).audio, 'aac');
  await execute(db, ['import-missing', movie.MaPhim, '--dir', dir], quiet);
  assert.equal(requests, 1);
  movie.Trailer3D = null;
  assert.equal(await processMovie(db, movie, opts), 'linked ' + path);
  assert.equal(requests, 1);
  await rm(join(dir, 'nex-Video-ID_01.mp4'));
  assert.equal(await processMovie(db, movie, opts), 'restored ' + path);
  assert.equal(requests, 2);
  movie.Trailer3D = '/trailers/manual.mp4';
  assert.equal(await processMovie(db, movie, opts), 'kept custom projection');
  assert.equal(requests, 2);
});

test('a bad catalog URL or downloader failure cannot overwrite an existing source', async t => {
  const dir = await scratch(t);
  for (const Trailer of ['https://bad.test/watch?v=Video-ID_01', 'https://youtube.com/shorts/no',
    'file:///private', 'https://bad@youtube.com/watch?v=Video-ID_01']) {
    const movie = { ...clip, Trailer };
    await assert.rejects(processMovie(catalog(movie), movie, { dir, fromDB: true }), /Not a matching/);
    assert.equal(movie.Trailer3D, clip.Trailer3D);
  }
  const movie = { ...clip };
  const fetchVideo = async () => { throw Error('Unavailable'); };
  await assert.rejects(processMovie(catalog(movie), movie, { dir, fromDB: true, fetchVideo }), /Unavailable/);
  assert.deepEqual(movie, clip);
  assert.deepEqual(await readdir(dir), []);
});

function mediaFixture(input, file) {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...input, file]);
}

test('local audio upgrades a preexisting silent file once and does not replace a working track', async t => {
  const dir = await scratch(t);
  const originals = join(dir, 'private');
  await mkdir(originals);
  const file = join(dir, 'nex-Video-ID_01.mp4');
  const audio = join(originals, 'Video-ID_01.wav');
  mediaFixture(['-f','lavfi','-i','color=blue:size=160x90:rate=12','-t','2','-c:v','libx264'], file);
  mediaFixture(['-f','lavfi','-i','anoisesrc=color=pink:amplitude=0.1:duration=2'], audio);
  const movie = { ...clip, Trailer3D: path };
  const db = catalog(movie);
  const args = ['import-missing', '--dir', dir, '--originals', originals];
  await execute(db, [...args, '--dry-run'], quiet);
  assert.equal((await probe(file, true)).audio, undefined);
  await execute(db, [...args, '--require-audio'], quiet);
  const result = await readFile(file);
  assert.equal((await probe(file, true)).audio, 'aac');
  assert.equal(movie.Trailer3D, path);
  await writeFile(audio, 'broken replacement');
  await execute(db, args, quiet);
  assert.deepEqual(await readFile(file), result);
});

test('reject a silent or mismatched sidecar and leave the old picture intact', async t => {
  const dir = await scratch(t);
  const file = join(dir, 'nex-Video-ID_01.mp4');
  const audio = join(dir, 'source.m4a');
  const db = catalog({ ...clip, Trailer3D: path });
  mediaFixture(['-f','lavfi','-i','color=green:size=160x90:rate=12','-t','2','-c:v','libx264'], file);
  const before = await readFile(file);
  for (const length of ['2','6']) {
    mediaFixture(['-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t',length], audio);
    await assert.rejects(execute(db, ['import', 'Video-ID_01', audio, '--dir', dir], quiet));
    assert.deepEqual(await readFile(file), before);
  }
  assert.deepEqual((await readdir(dir)).sort(), ['nex-Video-ID_01.mp4','source.m4a']);
});

test('an original with sound replaces an earlier picture-only import, even if the cut is different', async t => {
  const dir = await scratch(t);
  const file = join(dir, 'nex-Video-ID_01.mp4');
  const original = join(dir, 'full.mp4');
  mediaFixture(['-f','lavfi','-i','color=black:size=160x90:rate=12','-t','1','-c:v','libx264'], file);
  mediaFixture(['-f','lavfi','-i','color=red:size=160x90:rate=12','-f','lavfi','-i',
    'anoisesrc=color=pink:amplitude=0.1:duration=3','-t','3','-c:v','libx264','-c:a','aac'], original);
  const row = { ...clip };
  await execute(catalog(row), ['import', row.MaPhim, original, '--dir', dir], quiet);
  const media = await probe(file, true);
  assert.equal(media.audio, 'aac');
  assert(Math.abs(media.duration-3) < 0.2);
  assert.equal(row.Trailer3D, path);
});

test('youtube downloader rejects silent or audio-less streams and upgrades preexisting silent MP4s', async t => {
  const dir = await scratch(t);
  const { youtubeVideo } = require('./youtube-video.cjs');
  const silent = join(dir, 'silent.mp4');
  mediaFixture(['-f', 'lavfi', '-i', 'color=black:size=160x90:rate=12', '-f', 'lavfi', '-i',
    'anullsrc=r=48000:cl=stereo', '-t', '1', '-c:v', 'libx264', '-c:a', 'aac'], silent);
  const out = join(dir, 'nex-Video-ID_01.mp4');
  await assert.rejects(youtubeVideo('Video-ID_01', out, async (_p, args) => {
    const target = args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp4');
    await writeFile(target, await readFile(silent));
    return { stdout: `Video-ID_01\tmp4a.40.2\t1\t${target}` };
  }), /Audio is silent/);
  await assert.rejects(youtubeVideo('Video-ID_01', out, async () => ({
    stdout: 'Video-ID_01\tnone\t1\t/tmp/unused.mp4',
  })), /No matching public video stream with audio/);

  mediaFixture(['-f', 'lavfi', '-i', 'color=black:size=160x90:rate=12', '-t', '1', '-c:v', 'libx264'], out);
  const audible = join(dir, 'audible.mp4');
  mediaFixture(['-f', 'lavfi', '-i', 'color=red:size=160x90:rate=12', '-f', 'lavfi', '-i',
    'anoisesrc=color=pink:amplitude=0.1:duration=1', '-t', '1', '-c:v', 'libx264', '-c:a', 'aac'], audible);
  const movie = { ...clip, Trailer3D: path };
  const status = await processMovie(catalog(movie), movie, {
    dir,
    fromDB: true,
    fetchVideo: async (id, target) => youtubeVideo(id, target, async (_p, args) => {
      const dl = args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp4');
      await writeFile(dl, await readFile(audible));
      return { stdout: `${id}\tmp4a.40.2\t1\t${dl}` };
    }),
  });
  assert.equal(status, 'added audio to ' + path);
  assert.equal((await probe(out, true)).audio, 'aac');
});

test('audio-required mode reports missing audio for non-YouTube silent MP4s without originals', async t => {
  const dir = await scratch(t);
  const file = join(dir, 'nex-movie-local-film.mp4');
  mediaFixture(['-f', 'lavfi', '-i', 'color=black:size=160x90:rate=12', '-t', '1', '-c:v', 'libx264'], file);
  const movie = { ...clip, Trailer: null, Trailer3D: '/trailers/nex-movie-local-film.mp4' };
  const messages = [];
  const args = ['import-missing', '--require-audio', '--dir', dir, '--originals', join(dir, 'private')];
  await assert.rejects(execute(catalog(movie), args, line => messages.push(line)), /1 movie/);
  assert(messages.some(line => line.includes('movie-local-film.m4a')));
  assert.equal((await probe(file, true)).audio, undefined);
});

test('audio-required mode checks the decoded audio in an existing MP4', async t => {
  const dir = await scratch(t);
  const file = join(dir, 'nex-Video-ID_01.mp4');
  const db = catalog({ ...clip, Trailer3D: path });
  mediaFixture(['-f', 'lavfi', '-i', 'color=black:size=160x90:rate=12', '-f', 'lavfi', '-i',
    'anullsrc=r=48000:cl=stereo', '-t', '1', '-c:v', 'libx264', '-c:a', 'aac'], file);
  assert.equal((await probe(file, true)).audio, 'aac');
  await assert.rejects(execute(db, ['import-missing', '--require-audio', '--dir', dir,
    '--originals', join(dir, 'private')], quiet), /1 movie/);
});
