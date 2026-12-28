const { existsSync } = require('node:fs');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { youtubeVideo } = require('./youtube-video.cjs');
const { convert, downloadURL, probe } = require('./trailer-media.cjs');

const root = resolve(__dirname, '..');
const frontend = resolve(root, '../NexCinema-FE');
const defaultDir = existsSync(join(frontend, 'public')) ? join(frontend, 'public/trailers') : join(root, 'storage/trailers');
const template = join(root, 'storage/trailer-sources.json');
const sample = '/trailers/nex-orbit.mp4';
const usage = [
  'npm run trailers:missing -- [videoId|movieId] [--dry-run]  # read Phim.Trailer directly',
  'npm run trailers -- init                         # prepare a private source list',
  'npm run trailers -- import <videoId|movieId> <file|https-url> [--dry-run]',
  'npm run trailers -- import [--manifest file] [--dry-run]',
  'npm run trailers -- sync [--dry-run]             # attach files after migration',
  'Use --dir or TRAILER_DIR to select the folder served at /trailers/.',
].join('\n');

// Read only an ID from the database. The downloader builds the canonical URL.
function youtubeId(trailer) {
  let url;
  try { url = new URL(trailer); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const [, kind, part] = url.pathname.split('/');
  const host = url.hostname.replace(/^(www|m)\./, '');
  let id;
  if (host === 'youtu.be') id = kind;
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (kind === 'watch') id = url.searchParams.get('v');
    if (['shorts', 'embed', 'v', 'live'].includes(kind)) id = part;
  }
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

// The public YouTube ID survives a clean seed, unlike a local movie UUID.
function movieKey({ Trailer, MaPhim }) {
  const id = youtubeId(Trailer);
  if (id) return id;
  if (typeof MaPhim !== 'string' || !/^[\w-]{1,36}$/.test(MaPhim)) throw Error('Invalid movie ID.');
  return 'movie-' + MaPhim;
}

function safeError(error) {
  // Do not forward raw subprocess output, Prisma connection URLs or signed links.
  if (error.code === 'ENOENT') return 'Missing input file, ffmpeg or ffprobe.';
  if (error.cmd) return 'FFmpeg could not read or convert this file.';
  if (error.code) return 'Operation failed (' + error.code + ').';
  return error.message.replace(/https?:\S+/gi, '[URL]');
}

async function processMovie(db, movie, { dir, source, dryRun, request, fromDB, fetchVideo = youtubeVideo }) {
  const filename = 'nex-' + movieKey(movie) + '.mp4';
  const file = join(dir, filename);
  const path = '/trailers/' + filename;
  const current = movie.Trailer3D;
  if (current && current !== sample && current !== path) return 'kept custom projection';
  const existing = existsSync(file);
  if (existing) {
    await probe(file, true);
  } else if (fromDB) {
    const id = youtubeId(movie.Trailer);
    if (!id) {
      throw Error('Not a matching YouTube URL. Use import for a direct video file.');
    }
    if (dryRun) return 'would fetch video only ' + id + ' → ' + path;
    await fetchVideo(id, file);
  } else if (!source) {
    if (current === path) throw Error('Missing linked MP4: ' + filename);
    return 'no file';
  } else {
    if (/^[a-z]+:/i.test(source)) downloadURL(source);
    else if (!existsSync(source)) throw Error('Input file does not exist.');
    if (dryRun) return 'would import ' + path;
    await convert(source, file, request);
  }
  if (current === path) return existing ? 'already linked' : 'restored ' + path;
  if (dryRun) return 'would link ' + path;
  // Avoid replacing an edit made while FFmpeg was running. A verified file
  // remains usable by sync even if the DB is temporarily unavailable.
  const { count } = await db.phim.updateMany({
    where: { MaPhim: movie.MaPhim, Trailer: movie.Trailer, Trailer3D: current },
    data: { Trailer3D: path },
  });
  if (count !== 1) throw Error('Movie changed during import. Check it before running sync.');
  return 'linked ' + path;
}

async function execute(db, args, log = console.log) {
  const { values, positionals: [command, ...params] } = parseArgs({
    args, allowPositionals: true,
    options: { dir: { type: 'string' }, manifest: { type: 'string' }, 'dry-run': { type: 'boolean' } },
  });
  const fromDB = command === 'import-missing';
  const single = command === 'import' && params.length === 2;
  if (!['init', 'import', 'sync', 'import-missing'].includes(command)) throw Error(usage);
  if (params.length && !single && !(fromDB && params.length === 1)) throw Error(usage);
  if (values.manifest && (single || fromDB || command === 'sync')) throw Error(usage);
  const dryRun = Boolean(values['dry-run']);
  const dir = resolve(values.dir || process.env.TRAILER_DIR || defaultDir);
  const manifest = resolve(values.manifest || template);
  const movies = await db.phim.findMany({
    select: { MaPhim: true, TenPhim: true, Trailer: true, Trailer3D: true },
    orderBy: { TenPhim: 'asc' },
  });
  log('Media directory: ' + dir);
  const entries = movies.map(movie => ({ id: movieKey(movie), title: movie.TenPhim, source: '' }));
  if (command === 'init') {
    if (!dryRun) {
      await mkdir(dirname(manifest), { recursive: true });
      await mkdir(dir, { recursive: true });
      if (existsSync(manifest)) throw Error('Source list exists. Use --manifest with a new path to keep your edits.');
      await writeFile(manifest, JSON.stringify(entries, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
    log(entries.length + ' movies · ' + manifest);
    return;
  }

  let rows = entries;
  let base = process.cwd();
  if (params.length) {
    rows = [{ id: params[0], source: params[1] || '' }];
  } else if (command === 'import') {
    base = dirname(manifest);
    const parsed = JSON.parse(await readFile(manifest, 'utf8'));
    if (!Array.isArray(parsed) || parsed.some(r => typeof r?.id !== 'string' || typeof r.source !== 'string')) {
      throw Error('Expected an array of { id, source } entries.');
    }
    rows = parsed.filter(r => r.source.trim());
  }
  // Validate all identities before changing the first row.
  const seen = new Set();
  const jobs = rows.map(({ id, source }) => {
    const matches = movies.filter(m => movieKey(m) === id || m.MaPhim === id);
    if (matches.length !== 1) throw Error('Unknown or ambiguous movie. Check the source list.');
    const movie = matches[0];
    const key = movieKey(movie);
    if (seen.has(key) || movies.filter(m => movieKey(m) === key).length !== 1) throw Error('Duplicate movie key: ' + key);
    seen.add(key);
    const raw = source.trim();
    const input = raw && !/^[a-z]+:/i.test(raw) ? resolve(base, raw) : raw;
    return { movie, input };
  });

  let errors = 0;
  for (const { movie, input } of jobs) {
    try {
      const status = await processMovie(db, movie, { dir, source: input, dryRun, fromDB });
      log(movie.TenPhim + ' · ' + status);
    } catch (error) {
      errors++;
      log(movie.TenPhim + ' · ' + safeError(error));
    }
  }
  if (errors) throw Error(errors + ' movie(s) failed. Successfully imported files were kept.');
  if (!jobs.length) log(command === 'import' ? 'No sources supplied. Fill in source in ' + manifest : 'No movies in the catalog.');
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help')) return console.log(usage);
  require('dotenv').config({ path: join(root, '.env') });
  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient();
  try { await execute(db, args); } finally { await db.$disconnect(); }
}

if (require.main === module) main().catch(error => {
  console.error(safeError(error));
  process.exitCode = 1;
});
module.exports = { execute, movieKey, processMovie };
