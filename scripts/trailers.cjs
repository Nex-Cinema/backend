const { existsSync } = require('node:fs');
const { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { youtubeVideo } = require('./youtube-video.cjs');
const { addSound, checkSound, convert, downloadURL, probe } = require('./trailer-media.cjs');

const root = resolve(__dirname, '..');
const frontendPublic = resolve(root, '../NexCinema-FE/public');
const template = join(root, 'storage/trailer-sources.json');
const sample = '/trailers/nex-orbit.mp4';
const usage = [
  'npm run trailers:audio -- [videoId|movieId] [--dry-run]    # require original audio',
  'npm run trailers:missing -- [videoId|movieId] [--dry-run]  # read Phim.Trailer directly',
  'npm run trailers -- init                         # prepare a private source list',
  'npm run trailers -- import <videoId|movieId> <file|https-url> [--dry-run]',
  'npm run trailers -- import [--manifest file] [--dry-run]',
  'npm run trailers -- sync [--dry-run]             # attach files after migration',
  'Place original <videoId>.mp4 or <videoId>.m4a files in storage/trailer-originals/ to add sound.',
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

async function processMovie(db, movie, {
  dir, source, dryRun, request, fromDB, fetchVideo = youtubeVideo, requireAudio = false, missingAudio,
}) {
  const filename = 'nex-' + movieKey(movie) + '.mp4';
  const file = join(dir, filename);
  const path = '/trailers/' + filename;
  const current = movie.Trailer3D;
  if (current && current !== sample && current !== path) return 'kept custom projection';
  const existing = existsSync(file) ? await probe(file, true) : null;
  if (requireAudio && existing?.audio) await checkSound(file);
  const local = source && !/^[a-z]+:/i.test(source);
  const upgrade = local && !existing?.audio && (fromDB || existing || /\.(?:m4a|mp3|aac|flac|wav|ogg|opus)$/i.test(source));
  let upgradedYouTube = false;
  if (upgrade) {
    const id = youtubeId(movie.Trailer);
    const makePicture = fromDB && id
      ? target => (fetchVideo === youtubeVideo ? fetchVideo(id, target, { requireAudio: false }) : fetchVideo(id, target))
      : null;
    await addSound(source, file, { existing, dryRun, makePicture });
    if (dryRun) return 'would add local audio to ' + path;
  } else if (fromDB && (!existing || !existing.audio)) {
    const id = youtubeId(movie.Trailer);
    if (!id) {
      if (!existing) throw Error('Not a matching YouTube URL. Use import for a direct video file.');
      const name = movieKey(movie);
      missingAudio?.push(name);
      if (requireAudio) return 'missing original audio · ' + name + '.mp4 or ' + name + '.m4a';
    } else {
      if (dryRun) return (existing ? 'would add audio to ' : 'would fetch ') + id + ' → ' + path;
      if (existing) {
        await mkdir(dirname(file), { recursive: true });
        const stage = await mkdtemp(join(dirname(file), '.nex-fetch-'));
        try {
          const ready = join(stage, 'ready.mp4');
          await fetchVideo(id, ready);
          const checked = await probe(ready, true);
          if (!checked.audio) throw Error('Downloaded trailer has no audio track.');
          await checkSound(ready);
          if ((await probe(file, true)).audio) throw Error('The destination now has audio. Kept the newer file.');
          await rename(ready, file);
          upgradedYouTube = true;
        } finally {
          await rm(stage, { recursive: true, force: true });
        }
      } else {
        await fetchVideo(id, file);
      }
    }
  } else if (!existing) {
    if (!source) {
      if (current === path) throw Error('Missing linked MP4: ' + filename);
      return 'no file';
    }
    if (/^[a-z]+:/i.test(source)) downloadURL(source);
    else if (!existsSync(source)) throw Error('Input file does not exist.');
    if (dryRun) return 'would import ' + path;
    await convert(source, file, request);
  }
  if (current === path) {
    if (upgrade) return 'added local audio to ' + path;
    if (upgradedYouTube) return 'added audio to ' + path;
    if (!existing) return 'restored ' + path;
    return existing.audio ? 'already linked · audio present' : 'already linked · video only';
  }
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
    options: {
      dir: { type: 'string' }, manifest: { type: 'string' }, 'dry-run': { type: 'boolean' },
      'require-audio': { type: 'boolean' }, originals: { type: 'string' },
    },
  });
  const fromDB = command === 'import-missing';
  if (!fromDB && (values.originals || values['require-audio'])) throw Error(usage);
  const requireAudio = Boolean(values['require-audio']);
  const single = command === 'import' && params.length === 2;
  if (!['init', 'import', 'sync', 'import-missing'].includes(command)) throw Error(usage);
  if (params.length && !single && !(fromDB && params.length === 1)) throw Error(usage);
  if (values.manifest && (single || fromDB || command === 'sync')) throw Error(usage);
  const dryRun = Boolean(values['dry-run']);
  const configuredDir = values.dir || process.env.TRAILER_DIR;
  const dir = configuredDir
    ? resolve(configuredDir)
    : existsSync(frontendPublic) ? join(frontendPublic, 'trailers') : null;
  if (!dir && command !== 'init') {
    throw Error('Cannot find ../NexCinema-FE/public. Set TRAILER_DIR or --dir to the frontend public/trailers directory or the volume served at /trailers/.');
  }
  const manifest = resolve(values.manifest || template);
  const movies = await db.phim.findMany({
    select: { MaPhim: true, TenPhim: true, Trailer: true, Trailer3D: true },
    orderBy: { TenPhim: 'asc' },
  });
  if (dir) log('Media directory: ' + dir);
  const entries = movies.map(movie => ({ id: movieKey(movie), title: movie.TenPhim, source: '' }));
  if (command === 'init') {
    if (!dryRun) {
      await mkdir(dirname(manifest), { recursive: true });
      if (dir) await mkdir(dir, { recursive: true });
      if (existsSync(manifest)) throw Error('Source list exists. Use --manifest with a new path to keep your edits.');
      await writeFile(manifest, JSON.stringify(entries, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
    log(entries.length + ' movies · ' + manifest);
    return;
  }

  let rows = entries;
  let base = process.cwd();
  const originals = resolve(values.originals || process.env.TRAILER_ORIGINALS_DIR || join(root, 'storage/trailer-originals'));
  const files = fromDB && existsSync(originals) ? await readdir(originals, { withFileTypes: true }) : [];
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
    if (fromDB) {
      const matches = files.filter(entry => {
        if (!entry.isFile()) return false;
        const stem = entry.name.replace(/\.(mp4|mov|webm|mkv|m4a|mp3|aac|flac|wav|ogg|opus)$/i, '');
        return stem !== entry.name && (stem === key || stem === 'nex-' + key);
      });
      if (matches.length > 1) throw Error('Multiple originals for ' + key + '. Keep one matching file.');
      return { movie, input: matches.length ? join(originals, matches[0].name) : '' };
    }
    const raw = source.trim();
    const input = raw && !/^[a-z]+:/i.test(raw) ? resolve(base, raw) : raw;
    return { movie, input };
  });

  let errors = 0;
  const missingAudio = [];
  for (const { movie, input } of jobs) {
    try {
      const status = await processMovie(db, movie, {
        dir, source: input, dryRun, fromDB, requireAudio, missingAudio,
      });
      log(movie.TenPhim + ' · ' + status);
    } catch (error) {
      errors++;
      log(movie.TenPhim + ' · ' + safeError(error));
    }
  }
  if (missingAudio.length) {
    log(missingAudio.length + ' movie(s) missing audio · place originals in ' + originals);
    if (requireAudio && !dryRun) errors += missingAudio.length;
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
