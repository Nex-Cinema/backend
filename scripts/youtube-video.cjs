// This adapter receives a validated public video ID, never arbitrary downloader
// arguments, playlists or URLs from the database. Do not select mixed tracks.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { convert, probe } = require('./trailer-media.cjs');

const run = promisify(execFile);

async function youtubeVideo(id, output, exec = run) {
  if (!/^[\w-]{11}$/.test(id)) throw Error('Not a YouTube video ID.');
  const temp = await mkdtemp(join(tmpdir(), 'nex-youtube-'));
  try {
    const input = join(temp, 'video');
    const args = [
      '--ignore-config', '--no-plugin-dirs', '--no-js-runtimes', '--no-remote-components',
      '--no-playlist', '--no-cache-dir', '--no-check-formats', '--no-progress', '--no-simulate',
      '--force-ipv4', '--socket-timeout', '20', '--retries', '2', '--extractor-retries', '1',
      '--max-filesize', '512M', '--match-filters', 'availability=public & !is_live & !has_drm',
      '--format', 'bestvideo[acodec=none][protocol=https][height<=1080][width<=1920]',
      '--format-sort', 'res:1080,vcodec:h264,ext:mp4', '--fixup', 'never',
      '--print', 'after_move:%(id)s %(acodec)s %(duration)s', '--output', input,
      '--', 'https://www.youtube.com/watch?v=' + id,
    ];
    let info;
    try {
      const { stdout } = await exec('yt-dlp', args, { timeout: 300000 });
      info = stdout.trim().split(/\s+/);
    } catch (error) {
      if (error.code === 'ENOENT') throw Error('Install yt-dlp and make it available on PATH.');
      const status = error.stderr?.match(/HTTP Error (\d{3})/)?.[1];
      throw Error('No accessible public video-only stream' + (status ? ' (HTTP ' + status + ')' : '') + '.');
    }
    if (info[0] !== id || info[1] !== 'none' || !(Number(info[2]) > 0)) {
      throw Error('No matching public video-only stream.');
    }
    const video = await probe(input);
    if (video.audio || Math.abs(video.duration - Number(info[2])) > 1.5) throw Error('Unexpected media tracks or length.');
    return await convert(input, output);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

module.exports = { youtubeVideo };
