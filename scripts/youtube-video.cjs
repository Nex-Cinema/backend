// This adapter receives a validated public video ID, never arbitrary downloader
// arguments, playlists or URLs from the database.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { checkSound, convert, probe } = require('./trailer-media.cjs');

const run = promisify(execFile);

async function youtubeVideo(id, output, options = run) {
  if (!/^[\w-]{11}$/.test(id)) throw Error('Not a YouTube video ID.');
  const { exec = run, requireAudio = true } = typeof options === 'function' ? { exec: options } : options;
  const temp = await mkdtemp(join(tmpdir(), 'nex-youtube-'));
  try {
    const template = join(temp, 'video.%(ext)s');
    const format = requireAudio
      ? 'bestvideo[height<=1080][width<=1920]+bestaudio/best[acodec!=none][height<=1080][width<=1920]'
      : 'bestvideo[height<=1080][width<=1920]+bestaudio/bestvideo[height<=1080][width<=1920]/best[height<=1080][width<=1920]';
    const args = [
      '--ignore-config', '--no-plugin-dirs', '--js-runtimes', 'node:' + process.execPath, '--remote-components', 'ejs:github',
      '--no-playlist', '--no-check-formats', '--no-progress', '--no-simulate',
      '--force-ipv4', '--socket-timeout', '20', '--retries', '2', '--extractor-retries', '1',
      '--max-filesize', '512M', '--match-filters', 'availability=public & !is_live & !has_drm',
      '--format', format,
      '--format-sort', 'res:1080,vcodec:h264,acodec:aac,ext:mp4', '--merge-output-format', 'mp4/mkv',
      '--print', 'after_move:%(id)s\t%(acodec)s\t%(duration)s\t%(filepath)s', '--output', template,
      '--', 'https://www.youtube.com/watch?v=' + id,
    ];
    let info;
    try {
      const { stdout } = await exec('yt-dlp', args, { timeout: 300000 });
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      info = line.split('\t');
      if (info.length < 3) info = line.split(/\s+/);
    } catch (error) {
      if (error.code === 'ENOENT') throw Error('Install yt-dlp and make it available on PATH.');
      const status = error.stderr?.match(/HTTP Error (\d{3})/)?.[1];
      throw Error('No accessible public video stream' + (status ? ' (HTTP ' + status + ')' : '') + '.');
    }
    const duration = Number(info[2]);
    const hasAudioCodec = Boolean(info[1]) && info[1] !== 'none';
    if (info[0] !== id || !(duration > 0) || (requireAudio && !hasAudioCodec)) {
      throw Error(requireAudio ? 'No matching public video stream with audio.' : 'No matching public video stream.');
    }
    const downloaded = info[3] ? resolve(info[3]) : join(temp, 'video.mp4');
    if (dirname(downloaded) !== resolve(temp)) throw Error('Unexpected download path.');
    const video = await probe(downloaded);
    if ((requireAudio && !video.audio) || Math.abs(video.duration - duration) > 1.5) {
      throw Error('Unexpected media tracks or length.');
    }
    if (requireAudio) await checkSound(downloaded);
    return await convert(downloaded, output);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

module.exports = { youtubeVideo };
