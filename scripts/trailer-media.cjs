// CLI only. Never invoke FFmpeg on a URL or expose these functions as an API.
const { execFile } = require('node:child_process');
const { createWriteStream } = require('node:fs');
const { copyFile, lstat, mkdir, mkdtemp, link, rm, constants } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const maxBytes = 512 * 1024 * 1024;
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts';
const localOnly = ['-protocol_whitelist', 'file', '-format_whitelist', formats];
const youtube = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com)$/i;

function downloadURL(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Error('Invalid video URL.'); }
  if (youtube.test(url.hostname.replace(/\.$/, ''))) {
    throw Error('A YouTube player is not a video file. Supply a local file or an authorized direct download URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Expected a direct HTTPS download URL.');
  return url;
}

async function download(raw, target, request = fetch) {
  let url = downloadURL(raw);
  const signal = AbortSignal.timeout(180000);
  for (let i = 0; i < 5; i++) {
    const response = await request(url, { redirect: 'manual', signal }).catch(() => {
      throw Error('Could not reach video host.');
    });
    const next = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && next) {
      await response.body?.cancel();
      url = downloadURL(new URL(next, url).href);
      continue;
    }
    const type = response.headers.get('content-type') || '';
    if (response.status !== 200 || !response.body || /text\/|json|mpegurl|dash\+xml/i.test(type)) {
      await response.body?.cancel();
      throw Error('Expected a downloadable video file (HTTP ' + response.status + ').');
    }
    if (Number(response.headers.get('content-length')) > maxBytes) {
      await response.body.cancel();
      throw Error('Video exceeds 512 MiB.');
    }
    await pipeline(response.body, async function* bounded(chunks) {
      let bytes = 0;
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw Error('Video exceeds 512 MiB.');
        yield chunk;
      }
    }, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
    return;
  }
  throw Error('Too many redirects.');
}

async function probe(file, output = false) {
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw Error('Expected a non-empty file of at most 512 MiB.');
  const { stdout } = await run('ffprobe', [
    '-v', 'error', ...localOnly, '-show_entries',
    'format=duration,format_name:stream=codec_type,codec_name,pix_fmt,width,height:stream_disposition=attached_pic',
    '-of', 'json', file,
  ], { timeout: 30000 });
  const { streams, format } = JSON.parse(stdout);
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find(s => s.codec_type === 'audio');
  if (!video || !(Number(format.duration) > 0)) throw Error('No playable video track or duration.');
  const compatible = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p'
    && video.width <= 1920 && video.height <= 1080;
  if (output && (!format.format_name.split(',').includes('mp4') || !compatible || (audio && audio.codec_name !== 'aac'))) {
    throw Error('Expected an MP4 with H.264 video and optional AAC audio.');
  }
  return { compatible, audio: audio?.codec_name, duration: Number(format.duration) };
}

// Publish a fully verified file without overwriting an existing import. The
// private scratch directory also keeps raw downloads out of Vite's public tree.
async function convert(source, target, request) {
  const temp = await mkdtemp(join(tmpdir(), 'nex-media-'));
  try {
    let input = source;
    if (/^[a-z]+:/i.test(source)) {
      input = join(temp, 'source');
      await download(source, input, request);
    }
    const { compatible, audio, duration } = await probe(input);
    const result = join(temp, 'trailer.mp4');
    const encode = ['-vf', 'scale=w=min(1920\\,iw):h=min(1080\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '19', '-preset', 'fast', '-threads', '4'];
    await run('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', ...localOnly, '-i', input,
      '-map', '0:V:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
      ...(compatible ? ['-c:v', 'copy'] : encode),
      ...(audio === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '160k']),
      '-movflags', '+faststart', '-fs', String(maxBytes), result,
    ], { timeout: 900000 });
    const checked = await probe(result, true);
    if (Math.abs(checked.duration - duration) > 1 || Boolean(checked.audio) !== Boolean(audio)) {
      throw Error('Output duration or audio does not match the input.');
    }
    await mkdir(dirname(target), { recursive: true });
    try {
      await link(result, target);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      // On a separate media volume stage the verified output on that volume.
      const stage = await mkdtemp(join(dirname(target), '.nex-'));
      try {
        const local = join(stage, 'ready.mp4');
        await copyFile(result, local, constants.COPYFILE_EXCL);
        await link(local, target);
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    return checked;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

module.exports = { convert, downloadURL, probe };
