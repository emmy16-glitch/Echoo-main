import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { matchesUploadedFileSignature } from './uploadMediaSignature.js';

const MAX_ARTWORK_BYTES = 5 * 1024 * 1024;
const ARTWORK_DIRECTORY = path.join(process.cwd(), 'uploads', 'audio-covers');
const IMAGE_EXTENSIONS = Object.freeze({
  mjpeg: '.jpg',
  png: '.png',
  webp: '.webp',
});

export const selectEmbeddedArtworkStream = (streams) =>
  (Array.isArray(streams) ? streams : []).find((stream) =>
    Number(stream?.disposition?.attached_pic) === 1 &&
    Number.isInteger(stream?.index) &&
    Boolean(IMAGE_EXTENSIONS[String(stream?.codec_name || '').toLowerCase()])
  ) || null;

const run = (command, args, { captureStdout = false, timeoutMs = 15_000 } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* The process may already have exited. */ }
      finish(new Error('Embedded artwork extraction timed out.'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', finish);
    child.on('close', (code) => finish(
      code === 0 ? null : new Error(stderr.trim() || `Media process exited with code ${code}.`)
    ));
  });

const removeFile = async (filePath) => {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('Embedded audio artwork cleanup warning:', error?.message || error);
    }
  }
};

export const removeExtractedAudioArtwork = removeFile;

export async function extractEmbeddedAudioArtwork(audioPath) {
  let artworkPath = null;
  try {
    const probeOutput = await run(
      String(process.env.FFPROBE_PATH || 'ffprobe').trim() || 'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v',
        '-show_entries', 'stream=index,codec_name:stream_disposition=attached_pic',
        '-of', 'json',
        audioPath,
      ],
      { captureStdout: true }
    );
    const streams = JSON.parse(probeOutput).streams;
    const stream = selectEmbeddedArtworkStream(streams);
    if (!stream) return null;

    const extension = IMAGE_EXTENSIONS[String(stream.codec_name).toLowerCase()];
    await fs.promises.mkdir(ARTWORK_DIRECTORY, { recursive: true });
    artworkPath = path.join(ARTWORK_DIRECTORY, `${randomUUID()}${extension}`);
    await run(
      String(process.env.FFMPEG_PATH || 'ffmpeg').trim() || 'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-i', audioPath,
        '-map', `0:${stream.index}`,
        '-frames:v', '1',
        '-c:v', 'copy',
        '-fs', String(MAX_ARTWORK_BYTES),
        '-update', '1',
        artworkPath,
      ]
    );

    const stat = await fs.promises.stat(artworkPath);
    const artworkFile = await fs.promises.open(artworkPath, 'r');
    let header;
    try {
      header = Buffer.alloc(16);
      const { bytesRead } = await artworkFile.read(header, 0, header.length, 0);
      header = header.subarray(0, bytesRead);
    } finally {
      await artworkFile.close();
    }
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_ARTWORK_BYTES ||
      !matchesUploadedFileSignature({ originalname: artworkPath }, header)
    ) {
      await removeFile(artworkPath);
      return null;
    }

    return {
      coverArt: `/uploads/audio-covers/${path.basename(artworkPath)}`,
      path: artworkPath,
    };
  } catch (error) {
    await removeFile(artworkPath);
    console.warn('Embedded audio artwork extraction warning:', error?.message || error);
    return null;
  }
}
