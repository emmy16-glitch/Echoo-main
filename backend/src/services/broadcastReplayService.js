import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import Audio from '../models/Audio.js';
import { creatorOwnedReplayQuery } from './creatorOwnedReplayQuery.js';
import Broadcast from '../models/Broadcast.js';
import User from '../models/User.js';
import Station from '../models/Station.js';
import BroadcastAudioChunk from '../models/BroadcastAudioChunk.js';
import BroadcastProcessingJob from '../models/BroadcastProcessingJob.js';
import {
  getReplayOutputFile,
  pcmFromWavChunk,
} from './broadcastOutputService.js';
import {
  isCloudArchiveEnabled,
  isCloudBucketPublic,
  uploadToObjectStorage,
} from './audioArchiveService.js';
import { isTranscriptionConfigured } from './transcriptionGateway.js';
import { checkFfmpegCapability } from './audioTrimService.js';
import { reconstructServerRecordingFromSegments } from './serverRecordingReconstruction.js';
import { savedReplayFileAvailable } from './savedReplayFileVerification.js';
import {
  inspectRecoveryChunkTimeline,
  recoveryTimelineCoversDuration,
} from './recoveryChunkTimeline.js';

// ---------------------------------------------------------------------------
// Canonical server replay finalization.
//
// End Broadcast finalizes the bounded recording chunks already received
// during the live session into a real server-side MP3. A finished broadcast
// NEVER requires one giant client WAV upload.
//
// Sources, in order:
//  1. The always-on replay MP3 encoder output (uploads/replay/<id>.mp3).
//  2. Fallback: one-shot FFmpeg assembly from the durable chunk WAV files
//     (covers encoder outages and server restarts mid-broadcast).
//
// Idempotency: Audio.fileKey is `replay-<broadcastId>` (unique). Repeat
// finalize calls, browser retries and page refreshes all resolve to the same
// Audio record. An in-memory lock serializes concurrent finalizations.
// ---------------------------------------------------------------------------

const AUDIO_UPLOAD_DIR = path.join(process.cwd(), 'uploads', 'audio');
const locks = new Map();

const replayFileKey = (broadcastId) => `replay-${String(broadcastId)}`;

const safeTitle = (value, fallback = 'Live broadcast recording') => String(value || fallback)
  .trim()
  .replace(/[^a-z0-9]+/gi, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 80) || fallback;

const cleanHumanSegment = (value = '', fallback = '') =>
  String(value || fallback)
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .slice(0, 64)
    .trim();

const recordingDateStamp = (value = Date.now()) => {
  const date = new Date(value || Date.now());
  const safe = Number.isNaN(date.getTime()) ? new Date() : date;
  const pad = (part) => String(part).padStart(2, '0');
  return `${safe.getFullYear()}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())} ${pad(safe.getHours())}-${pad(safe.getMinutes())}`;
};

const buildHumanRecordingName = ({ title, channelName, startedAt, extension = 'mp3' } = {}) => {
  const parts = ['Echoo'];
  const channel = cleanHumanSegment(channelName);
  const recordingTitle = cleanHumanSegment(title, 'Live broadcast');
  if (channel && channel.toLowerCase() !== recordingTitle.toLowerCase()) parts.push(channel);
  parts.push(recordingTitle, recordingDateStamp(startedAt));
  return `${parts.join(' - ')}.${extension}`;
};

const runCommand = (command, args, { timeoutMs = 60_000 } = {}) =>
  new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already closed */ }
      finish(reject, new Error(`${command} timed out`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      stdout = `${stdout}${chunk.toString('utf8')}`.slice(-16_000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_000);
    });
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish(resolve, { code, signal, stdout, stderr });
        return;
      }
      finish(
        reject,
        new Error(
          `${command} exited with code ${code ?? 'unknown'}${signal ? ` (${signal})` : ''}: ${stderr.trim().slice(0, 500)}`
        )
      );
    });
  });

const applyEchooMp3Metadata = async ({ filePath, title, artist, startedAt } = {}) => {
  const taggedPath = `${filePath}.tagged.mp3`;
  try {
    const year = String(new Date(startedAt || Date.now()).getFullYear());
    await runCommand(
      ffmpegPath(),
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', filePath,
        '-map', '0:a:0',
        '-c', 'copy',
        '-metadata', `title=${cleanHumanSegment(title, 'Live broadcast')}`,
        '-metadata', `artist=${cleanHumanSegment(artist, 'Echoo Creator')}`,
        '-metadata', 'album=Echoo Recordings',
        '-metadata', `date=${year}`,
        '-metadata', 'comment=Recorded with Echoo',
        taggedPath,
      ],
      { timeoutMs: 60_000 }
    );
    await fs.rename(taggedPath, filePath);
    return true;
  } catch {
    await fs.rm(taggedPath, { force: true }).catch(() => null);
    return false;
  }
};

// Commit the link before deleting source chunks or server recovery files.
// A transient MongoDB failure must never turn a verified multi-hour MP3 into
// a successful-but-unfindable recording.
const linkCanonicalReplay = async (broadcastId, audioId, replaySource = '') => {
  const result = await Broadcast.updateOne(
    { _id: broadcastId, isDeleted: false },
    { $set: {
      replayAudio: audioId, replayAudioId: audioId, replayStatus: 'ready',
      ...(replaySource === 'server-segments' ? {
        'serverRecording.segments.recoveryStatus': 'ready',
        'serverRecording.segments.recoveryError': null,
      } : {}),
    } }
  );
  if (!result.matchedCount) throw new Error('Replay could not be durably linked to its broadcast. Recovery files retained.');
};

// A configured cloud archive is a durability requirement. Keep the local
// recording and retry the processing job until both upload and DB commit pass.
const ensureReplayArchived = async (audio, broadcastId) => {
  if (!isCloudArchiveEnabled() || (audio.storage === 'cloud' && audio.cloudKey)) return;
  try {
    const { objectKey, url } = await uploadToObjectStorage(
      path.join(AUDIO_UPLOAD_DIR, audio.filename), audio.filename, audio.mimeType,
    );
    const archived = await Audio.updateOne({ _id: audio._id, isDeleted: false }, { $set: {
      storage: 'cloud', cloudKey: objectKey,
      cloudUrl: isCloudBucketPublic() ? url : null,
    } });
    if (!archived.matchedCount) throw new Error('Replay archive could not be linked');
    audio.storage = 'cloud';
    audio.cloudKey = objectKey;
  } catch {
    // Also cover retries initiated after an earlier finalization job finished.
    // Do not reset a job currently owned by a processing worker.
    await BroadcastProcessingJob.updateOne(
      { broadcastId, jobType: 'audio_finalization', chunkId: null },
      { $setOnInsert: { broadcastId, jobType: 'audio_finalization', chunkId: null,
        status: 'queued', availableAt: new Date() } },
      { upsert: true },
    ).catch(() => null);
    await BroadcastProcessingJob.updateOne(
      { broadcastId, jobType: 'audio_finalization', chunkId: null, status: { $in: ['failed', 'completed'] } },
      { $set: { status: 'queued', availableAt: new Date(), completedAt: null,
        attempts: 0, error: 'Retrying replay cloud archive' } },
    ).catch(() => null);
    throw Object.assign(new Error('Replay cloud archive pending; local recording and recovery files retained.'), {
      code: 'REPLAY_ARCHIVE_PENDING', retryable: true, waiting: true,
    });
  }
};

const cleanupReplaySources = async (broadcastId, chunks) => {
  // Transcription owns its input files while configured.
  if (!isTranscriptionConfigured()) {
    const sources = chunks || await BroadcastAudioChunk.find({ broadcastId });
    await BroadcastAudioChunk.deleteMany({ broadcastId }).catch(() => null);
    for (const chunk of sources) {
      if (chunk?.filePath) await fs.rm(chunk.filePath, { force: true }).catch(() => null);
    }
    const chunkDir = path.join(process.cwd(), 'uploads', 'transcript-chunks', String(broadcastId));
    await fs.rm(chunkDir, { recursive: true, force: true }).catch(() => null);
  }
  const replayFile = getReplayOutputFile(broadcastId);
  if (replayFile) await fs.rm(replayFile.path, { force: true }).catch(() => null);
};

const fileExists = async (filePath) => {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
};

// A real MP3 starts with an ID3 tag or an MPEG frame-sync word. This rejects
// truncated/empty encoder output and WAV bytes wearing an .mp3 name.
export const isRealMp3Bytes = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (buffer.toString('ascii', 0, 3) === 'ID3') return true;
  return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
};

const ffprobePath = () => String(process.env.FFPROBE_PATH || 'ffprobe').trim() || 'ffprobe';
const ffmpegPath = () => String(process.env.FFMPEG_PATH || 'ffmpeg').trim() || 'ffmpeg';

const probeMp3DurationSeconds = async (filePath) => {
  try {
    const probed = await runCommand(
      ffprobePath(),
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { timeoutMs: 30_000 }
    );
    const seconds = Number(String(probed.stdout || '').trim());
    if (Number.isFinite(seconds) && seconds > 0) return seconds;
  } catch {
    // Fall through to estimation.
  }
  return 0;
};

const assembleChunksToMp3 = async ({ chunks, outputPath, bitrate }) => {
  // FFmpeg concat demuxer over the per-chunk WAV files: headers are parsed
  // per file, so no giant in-memory PCM buffer is ever built.
  const listPath = `${outputPath}.concat.txt`;
  const lines = chunks.map((chunk) => `file '${String(chunk.filePath).replace(/'/g, "'\\''")}'`).join('\n');
  await fs.writeFile(listPath, `${lines}\n`);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(
        ffmpegPath(),
        ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-vn', '-c:a', 'libmp3lame', '-b:a', bitrate, '-f', 'mp3', outputPath],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
      );
      let stderr = '';
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* done */ } reject(new Error('Replay assembly timed out')); }, 10 * 60 * 1000);
      child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8').slice(0, 2000); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Replay assembly failed (code ${code}): ${stderr.trim().slice(0, 300)}`));
      });
    });
  } finally {
    await fs.rm(listPath, { force: true }).catch(() => null);
  }
};

const mp3Bitrate = () => {
  // Live replays are a high-fidelity derivative of the 48 kHz PCM master.
  // Keep this independent from generic/manual-upload archive settings.
  const raw = String(process.env.AUDIO_REPLAY_MP3_BITRATE || '320k').trim() || '320k';
  return /^\d+k$/i.test(raw) ? raw.toLowerCase() : '320k';
};

const wavHeader = ({ dataBytes, sampleRate = 48000, channels = 2, bitDepth = 24 } = {}) => {
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const safeBytes = Math.max(0, Math.floor(Number(dataBytes) || 0));

  if (safeBytes <= 0xffffffff - 36) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + safeBytes, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitDepth, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(safeBytes, 40);
    return header;
  }

  // RF64 keeps long-session WAV recovery valid beyond RIFF's 4 GiB limit.
  const header = Buffer.alloc(80);
  const writeU64LE = (offset, value) => {
    const low = value % 0x100000000;
    const high = Math.floor(value / 0x100000000);
    header.writeUInt32LE(low >>> 0, offset);
    header.writeUInt32LE(high >>> 0, offset + 4);
  };
  header.write('RF64', 0, 'ascii');
  header.writeUInt32LE(0xffffffff, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('ds64', 12, 'ascii');
  header.writeUInt32LE(28, 16);
  writeU64LE(20, 72 + safeBytes);
  writeU64LE(28, safeBytes);
  writeU64LE(36, Math.floor(safeBytes / blockAlign));
  header.writeUInt32LE(0, 44);
  header.write('fmt ', 48, 'ascii');
  header.writeUInt32LE(16, 52);
  header.writeUInt16LE(1, 56);
  header.writeUInt16LE(channels, 58);
  header.writeUInt32LE(sampleRate, 60);
  header.writeUInt32LE(byteRate, 64);
  header.writeUInt16LE(blockAlign, 68);
  header.writeUInt16LE(bitDepth, 70);
  header.write('data', 72, 'ascii');
  header.writeUInt32LE(0xffffffff, 76);
  return header;
};

const assembleChunksToWav = async ({ chunks, outputPath }) => {
  let totalPcmBytes = 0;

  // First pass validates and sizes each bounded chunk without retaining the
  // full recording in memory.
  for (const chunk of chunks) {
    const buffer = await fs.readFile(chunk.filePath);
    totalPcmBytes += pcmFromWavChunk(buffer).length;
  }

  await fs.writeFile(outputPath, wavHeader({ dataBytes: totalPcmBytes }));

  // Second pass appends one chunk at a time, so multi-hour recovery remains
  // memory-bounded even when the fallback WAV is several gigabytes.
  for (const chunk of chunks) {
    const buffer = await fs.readFile(chunk.filePath);
    await fs.appendFile(outputPath, pcmFromWavChunk(buffer));
  }

  return {
    bytes: totalPcmBytes,
    duration: totalPcmBytes / (48000 * 2 * 3),
  };
};

export const estimateReplayDurationSeconds = ({
  chunks = [],
  serverPcmBytes = 0,
  startedAt = null,
  endedAt = null,
} = {}) => {
  const fromChunks = chunks.reduce(
    (total, chunk) => total + Math.max(0, (Number(chunk.endMs) || 0) - (Number(chunk.startMs) || 0)),
    0
  ) / 1000;
  if (fromChunks > 0) return Math.round(fromChunks * 10) / 10;

  // LiveKit Track Egress feeds Echoo raw pcm_s16le: 48 kHz, stereo, 2 bytes
  // per sample. Never estimate duration from the encoded MP3 file size.
  const pcmBytes = Math.max(0, Number(serverPcmBytes) || 0);
  if (pcmBytes > 0) {
    return Math.round((pcmBytes / (48000 * 2 * 2)) * 10) / 10;
  }

  const start = new Date(startedAt || 0).getTime();
  const end = new Date(endedAt || 0).getTime();
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    return Math.round(((end - start) / 1000) * 10) / 10;
  }
  return 0;
};

export const isTrustedCompletedServerReplay = ({
  status = '',
  persistedFileBytes = 0,
  actualFileBytes = 0,
  pcmBytes = 0,
  probedDurationSeconds = 0,
  expectedWallSeconds = 0,
} = {}) => {
  const actual = Math.max(0, Number(actualFileBytes) || 0);
  const persisted = Math.max(0, Number(persistedFileBytes) || 0);
  const pcm = Math.max(0, Number(pcmBytes) || 0);
  const duration = Math.max(0, Number(probedDurationSeconds) || 0);

  if (String(status || '').toLowerCase() !== 'completed' || actual <= 0) return false;
  if (persisted > 0 && actual !== persisted) return false;
  if (duration <= 0) return false;

  // LiveKit Track Egress supplies raw 48 kHz stereo s16le PCM. If FFmpeg
  // produced a much shorter MP3 than the PCM we actually received, never
  // publish that truncated file as the canonical replay.
  if (pcm > 0) {
    const expectedDuration = pcm / (48000 * 2 * 2);
    const tolerance = Math.max(3, expectedDuration * 0.02);
    if (duration + tolerance < expectedDuration) return false;
  }
  // A connection gap may have delivered fewer PCM frames than wall time.
  // Comparing only against received PCM would then approve a shortened MP3.
  const wall = Math.max(0, Number(expectedWallSeconds) || 0);
  if (wall > 0) {
    const tolerance = Math.max(2, Math.min(8, wall * 0.001));
    if (duration + tolerance < wall) return false;
  }

  return true;
};

export async function finalizeBroadcastReplay({ broadcastId, creatorId, expectedChunkCount = 0, uploadErrors = 0 } = {}) {
  const bid = String(broadcastId || '');
  if (!bid) throw Object.assign(new Error('broadcastId is required'), { status: 400, code: 'INVALID_BROADCAST' });

  // Reserve a place in the FIFO before awaiting anything. Several waiters
  // awakened by the same earlier finalization must not run concurrently.
  const preceding = locks.get(bid);
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  locks.set(bid, gate);
  try {
    if (preceding) await preceding;
    const recordingTooling = await checkFfmpegCapability();
    return await finalizeInner({
      broadcastId: bid,
      creatorId,
      expectedChunkCount,
      uploadErrors,
      toolingAvailable: recordingTooling.ok,
    });
  } finally {
    if (locks.get(bid) === gate) locks.delete(bid);
    release();
  }
}

async function finalizeInner({
  broadcastId,
  creatorId,
  expectedChunkCount,
  uploadErrors,
  toolingAvailable = true,
}) {
  const fileKey = replayFileKey(broadcastId);

  // Fetch and authorize the broadcast before trusting any idempotent replay.
  // A stale Audio ID must never bypass this check or count as durable media.
  const broadcast = await Broadcast.findOne({ _id: broadcastId, isDeleted: false })
    .select('_id creator station title description coverArt status replayAudio replayAudioId replayStatus startedAt startTime endedAt serverRecording.status serverRecording.startedAt serverRecording.endedAt serverRecording.pcmBytes serverRecording.fileBytes serverRecording.segments');
  if (!broadcast) {
    const error = new Error('Broadcast not found.');
    error.status = 404;
    error.code = 'BROADCAST_NOT_FOUND';
    throw error;
  }
  const broadcastCreatorId = String(broadcast.creator || '');
  if (creatorId && broadcastCreatorId !== String(creatorId)) {
    const error = new Error('Only the broadcast creator can finalize its recording.');
    error.status = 403;
    error.code = 'REPLAY_FORBIDDEN';
    throw error;
  }
  // Crash/redeploy can leave the Audio row and its unique fileKey intact
  // while the underlying MP3 disappears. Verify physical bytes (or a
  // registered cloud archive) before reporting success or deleting chunks.
  const already = await Audio.findOne(creatorOwnedReplayQuery(broadcastCreatorId, { fileKey }))
    .select('_id filename fileSize mimeType storage cloudKey isDeleted');
  const linkedId = broadcast.replayAudioId || broadcast.replayAudio;
  const existing = already || (linkedId
    ? await Audio.findOne(creatorOwnedReplayQuery(broadcastCreatorId, { _id: linkedId, sourceBroadcast: broadcast._id }))
      .select('_id filename fileSize mimeType storage cloudKey isDeleted')
    : null);
  if (existing) {
    if (await savedReplayFileAvailable(existing)) {
      await ensureReplayArchived(existing, broadcastId);
      await linkCanonicalReplay(broadcastId, existing._id);
      await cleanupReplaySources(broadcastId);
      return { status: 'ready', audioId: String(existing._id), duplicate: true };
    }
    await Broadcast.updateOne(
      { _id: broadcastId, isDeleted: false },
      { $set: {
        replayAudio: existing._id,
        replayAudioId: existing._id,
        replayStatus: 'incomplete',
        'assetStatus.audio': 'processing',
      } },
    );
    // Continue through the same validated recovery sources used for a new
    // replay. Repair this Audio identity instead of creating a duplicate row.
  }
  if (linkedId && !existing) {
    await Broadcast.updateOne(
      { _id: broadcastId, isDeleted: false },
      { $set: { replayStatus: 'incomplete', 'assetStatus.audio': 'processing' } },
    );
    return { status: 'incomplete', audioId: null, duplicate: true,
      reason: 'linked-replay-record-unavailable' };
  }

  const chunks = await BroadcastAudioChunk.find({ broadcastId }).sort({ chunkIndex: 1 });
  const indices = chunks.map((chunk) => Number(chunk.chunkIndex));
  const maxIndex = indices.length ? Math.max(...indices) : -1;
  const contiguous = indices.length > 0 && indices.every((value, position) => value === position) && maxIndex === indices.length - 1;
  const expected = Math.max(Number(expectedChunkCount) || 0, chunks.length, maxIndex + 1);

  // No durable audio at all: keep every recovery path, create nothing.
  const replayFile = getReplayOutputFile(broadcastId);
  const replayExists = replayFile ? await fileExists(replayFile.path) : false;
  let replayBytes = 0;
  if (replayExists) {
    try {
      replayBytes = (await fs.stat(replayFile.path)).size;
    } catch {
      replayBytes = 0;
    }
  }
  const serverRecordingStatus = String(broadcast.serverRecording?.status || '').toLowerCase();
  const persistedReplayBytes = Math.max(0, Number(broadcast.serverRecording?.fileBytes) || 0);
  const streamFileLooksOwned =
    serverRecordingStatus === 'completed' &&
    replayBytes > 0 &&
    (!persistedReplayBytes || replayBytes === persistedReplayBytes);
  const segmentState = broadcast.serverRecording?.segments;
  // Never read an active FFmpeg output; retry in the background if shutdown
  // has not completed. The original files remain untouched on every failure.
  const canReconstructSegments = toolingAvailable &&
    Boolean(segmentState?.attemptId) &&
    !['starting', 'active', 'recovering'].includes(serverRecordingStatus) &&
    !['live', 'starting', 'ending'].includes(String(broadcast.status || ''));

  if (!chunks.length && !streamFileLooksOwned && !canReconstructSegments) {
    if (existing) return {
      status: 'incomplete', audioId: null, duplicate: true,
      reason: 'linked-replay-file-unavailable',
    };
    const interruptedServerFile = replayBytes > 0;
    await Broadcast.updateOne(
      { _id: broadcastId },
      { $set: { replayStatus: interruptedServerFile ? 'incomplete' : 'empty' } }
    ).catch(() => null);
    return interruptedServerFile
      ? {
          status: 'incomplete',
          audioId: null,
          receivedChunks: 0,
          expectedChunks: Math.max(0, Number(expectedChunkCount) || 0),
          missingChunkIndices: [],
          uploadErrors: Number(uploadErrors) || 0,
          reason: 'server-recording-not-complete',
        }
      : { status: 'empty', audioId: null };
  }

  // Do not silently truncate: gaps, shortfalls, or transport errors keep the
  // local recovery master alive and report incomplete for an explicit retry.
  const accounted = chunks.length > 0 && contiguous && chunks.length >= expected && Number(uploadErrors) <= 0;
  const missing = [];
  if (chunks.length) {
    const seen = new Set(indices);
    const upperBound = Math.max(maxIndex, expected - 1);
    for (let index = 0; index <= upperBound && missing.length < 50; index += 1) {
      if (!seen.has(index)) missing.push(index);
    }
  }
  if (!accounted && !streamFileLooksOwned && !canReconstructSegments) {
    await Broadcast.updateOne({ _id: broadcastId }, { $set: { replayStatus: 'incomplete' } }).catch(() => null);
    return {
      status: 'incomplete',
      audioId: null,
      receivedChunks: chunks.length,
      expectedChunks: expected,
      missingChunkIndices: missing.slice(0, 50),
      uploadErrors: Number(uploadErrors) || 0,
    };
  }

  const bitrate = mp3Bitrate();
  const fallbackToWav = !toolingAvailable;
  const extension = fallbackToWav ? 'wav' : 'mp3';
  const mimeType = fallbackToWav ? 'audio/wav' : 'audio/mpeg';
  // Unique immutable file per attempt: two backend workers must never write
  // into, or delete, the same canonical replay when racing across processes.
  const filename = `replay-${broadcastId}-${randomUUID()}.${extension}`;
  await fs.mkdir(AUDIO_UPLOAD_DIR, { recursive: true });
  const finalPath = path.join(AUDIO_UPLOAD_DIR, filename);

  // Prefer the always-on streamed replay MP3 when tooling exists. Lightweight
  // staging hosts without FFmpeg get a durable WAV assembled directly from
  // validated PCM chunks so End Broadcast still completes without a retry loop.
  let replaySource = null;
  if (streamFileLooksOwned) {
    try {
      const header = Buffer.alloc(4);
      const handle = await fs.open(replayFile.path, 'r');
      await handle.read(header, 0, 4, 0);
      await handle.close();
      const streamDuration = await probeMp3DurationSeconds(replayFile.path);
      if (
        isRealMp3Bytes(header) &&
        isTrustedCompletedServerReplay({
          status: serverRecordingStatus,
          persistedFileBytes: persistedReplayBytes,
          actualFileBytes: replayBytes,
          pcmBytes: broadcast.serverRecording?.pcmBytes,
          probedDurationSeconds: streamDuration,
          expectedWallSeconds: (() => {
            const started = new Date(broadcast.serverRecording?.startedAt || broadcast.startedAt || 0).getTime();
            const ended = new Date(broadcast.endedAt || broadcast.serverRecording?.endedAt || 0).getTime();
            return started > 0 && ended > started ? (ended - started) / 1000 : 0;
          })(),
        })
      ) {
        replaySource = 'stream';
      }
    } catch {
      replaySource = null;
    }
  }
  if (!replaySource && canReconstructSegments) {
    const pcmDuration = Math.max(0, Number(broadcast.serverRecording?.pcmBytes) || 0) /
      (48000 * 2 * 2);
    const started = new Date(broadcast.serverRecording?.startedAt || broadcast.startedAt || 0).getTime();
    const ended = new Date(broadcast.endedAt || broadcast.serverRecording?.endedAt || 0).getTime();
    const wallDuration = Number.isFinite(started) && started > 0 && ended > started
      ? (ended - started) / 1000 : 0;
    const expectedDuration = Math.max(pcmDuration, wallDuration);
    try {
      await Broadcast.updateOne({ _id: broadcastId }, {
        $set: { 'serverRecording.segments.recoveryStatus': 'recovering' },
      }).catch(() => null);
      const rebuilt = await reconstructServerRecordingFromSegments({
        broadcastId,
        attemptId: segmentState.attemptId,
        segmentStatus: segmentState.status,
        completedSegments: segmentState.completedSegments,
        segmentSeconds: segmentState.segmentSeconds || 600,
        expectedDurationSeconds: expectedDuration,
        outputPath: finalPath,
      });
      if (rebuilt.status === 'ready') {
        replaySource = 'server-segments';
      } else {
        await Broadcast.updateOne({ _id: broadcastId }, {
          $set: {
            'serverRecording.segments.recoveryStatus': 'incomplete',
            'serverRecording.segments.recoveryError': String(rebuilt.reason || 'recovery-incomplete').slice(0, 300),
          },
        }).catch(() => null);
      }
    } catch (error) {
      console.warn('[Echoo Replay] segment reconstruction deferred:', error?.message || error);
      await Broadcast.updateOne({ _id: broadcastId }, {
        $set: {
          'serverRecording.segments.recoveryStatus': 'failed',
          'serverRecording.segments.recoveryError': 'Segment reconstruction failed; original recordings preserved for retry.',
        },
      }).catch(() => null);
    }
  }
  if (!replaySource) {
    const timeline = inspectRecoveryChunkTimeline(chunks);
    const startedAt = new Date(broadcast.startedAt || broadcast.startTime || 0).getTime();
    const endedAt = new Date(broadcast.endedAt || 0).getTime();
    const expectedDurationSeconds =
      Number.isFinite(startedAt) && startedAt > 0 &&
      Number.isFinite(endedAt) && endedAt > startedAt
        ? (endedAt - startedAt) / 1000
        : 0;
    const timelineCoversBroadcast = timeline.valid &&
      recoveryTimelineCoversDuration(timeline, expectedDurationSeconds);
    if (!accounted || !timeline.valid || !timelineCoversBroadcast) {
      await Broadcast.updateOne({ _id: broadcastId }, { $set: { replayStatus: 'incomplete' } }).catch(() => null);
      return {
        status: 'incomplete',
        audioId: null,
        receivedChunks: chunks.length,
        expectedChunks: expected,
        missingChunkIndices: missing.slice(0, 50),
        uploadErrors: Number(uploadErrors) || 0,
        ...(timeline.valid && !timelineCoversBroadcast
          ? {
              reason: 'recovery-duration-shortfall',
              expectedDurationSeconds: Math.round(expectedDurationSeconds),
              recoveredDurationSeconds: Math.round(timeline.durationMs / 1000),
            }
          : !timeline.valid && accounted
            ? { reason: timeline.reason, invalidTimelineChunkIndex: timeline.chunkIndex }
            : {}),
      };
    }
    // Validate every chunk before the assembly so one corrupt file fails
    // loudly instead of producing a silently wrong replay.
    for (const chunk of chunks) {
      let buffer = null;
      try {
        buffer = await fs.readFile(chunk.filePath);
      } catch {
        buffer = null;
      }
      if (!buffer) {
        await Broadcast.updateOne({ _id: broadcastId }, { $set: { replayStatus: 'incomplete' } }).catch(() => null);
        return { status: 'incomplete', audioId: null, receivedChunks: chunks.length, expectedChunks: expected, missingChunkIndices: missing.slice(0, 50), uploadErrors: Number(uploadErrors) || 0, reason: 'chunk-file-missing' };
      }
      try {
        pcmFromWavChunk(buffer);
      } catch {
        await Broadcast.updateOne({ _id: broadcastId }, { $set: { replayStatus: 'incomplete' } }).catch(() => null);
        return { status: 'incomplete', audioId: null, receivedChunks: chunks.length, expectedChunks: expected, missingChunkIndices: missing.slice(0, 50), uploadErrors: Number(uploadErrors) || 0, reason: 'chunk-invalid' };
      }
    }
    if (fallbackToWav) {
      await assembleChunksToWav({ chunks, outputPath: finalPath });
      replaySource = 'assembled-wav';
    } else {
      await assembleChunksToMp3({ chunks, outputPath: finalPath, bitrate });
      replaySource = 'assembled';
    }
  } else if (replaySource === 'stream') {
    await fs.copyFile(replayFile.path, finalPath);
  }

  const header = Buffer.alloc(12);
  const verifyHandle = await fs.open(finalPath, 'r');
  await verifyHandle.read(header, 0, 12, 0);
  await verifyHandle.close();
  const verified = fallbackToWav
    ? ((header.toString('ascii', 0, 4) === 'RIFF' || header.toString('ascii', 0, 4) === 'RF64') &&
      header.toString('ascii', 8, 12) === 'WAVE')
    : isRealMp3Bytes(header.subarray(0, 4));
  if (!verified) {
    await fs.rm(finalPath, { force: true }).catch(() => null);
    await Broadcast.updateOne({ _id: broadcastId }, { $set: { replayStatus: 'failed' } }).catch(() => null);
    const error = new Error('Replay verification failed; recovery data kept.');
    error.status = 500;
    error.code = 'REPLAY_VERIFY_FAILED';
    throw error;
  }
  const [creatorProfile, stationProfile] = await Promise.all([
    User.findById(broadcast.creator)
      .select('displayName username creatorProfile.artistName creatorProfile.organizationName')
      .lean()
      .catch(() => null),
    Station.findById(broadcast.station).select('name').lean().catch(() => null),
  ]);
  const creatorName =
    creatorProfile?.creatorProfile?.artistName ||
    creatorProfile?.creatorProfile?.organizationName ||
    creatorProfile?.displayName ||
    creatorProfile?.username ||
    'Echoo Creator';
  const channelName = stationProfile?.name || '';
  if (!fallbackToWav) {
    await applyEchooMp3Metadata({
      filePath: finalPath,
      title: broadcast.title,
      artist: channelName || creatorName,
      startedAt: broadcast.startedAt || broadcast.startTime || Date.now(),
    }).catch(() => false);
  }

  // Durability barrier before publishing Audio in MongoDB. Flush actual audio
  // bytes rather than trusting an FFmpeg close or a copied file header.
  const finalHandle = await fs.open(finalPath, 'r');
  try { await finalHandle.sync(); } finally { await finalHandle.close(); }
  const stat = await fs.stat(finalPath);
  const probedDuration = fallbackToWav ? 0 : await probeMp3DurationSeconds(finalPath);
  const duration = probedDuration || estimateReplayDurationSeconds({
    chunks,
    serverPcmBytes: broadcast.serverRecording?.pcmBytes,
    startedAt: broadcast.startedAt || broadcast.startTime,
    endedAt: broadcast.endedAt,
  });

  const title = safeTitle(broadcast.title);
  const humanFilename = buildHumanRecordingName({
    title: broadcast.title,
    channelName,
    startedAt: broadcast.startedAt || broadcast.startTime || Date.now(),
    extension,
  });
  let audio = null;
  try {
    const media = {
      filename,
      fileUrl: `/uploads/audio/${filename}`,
      originalName: humanFilename,
      fileSize: stat.size,
      mimeType,
      duration,
      storage: 'local',
      cloudKey: null,
      cloudUrl: null,
      ...(broadcast.coverArt ? { coverArt: broadcast.coverArt, coverArtMode: 'uploaded' } : {}),
    };
    if (existing) {
      // Compare the previous media identity so another process cannot replace
      // a replay that a concurrent repair has already committed.
      audio = await Audio.findOneAndUpdate(
        creatorOwnedReplayQuery(broadcastCreatorId, {
          _id: existing._id, filename: existing.filename, fileSize: existing.fileSize,
        }),
        { $set: media },
        { new: true, runValidators: true },
      );
      if (!audio) {
        const winner = await Audio.findOne(creatorOwnedReplayQuery(broadcastCreatorId, { _id: existing._id }));
        if (!await savedReplayFileAvailable(winner)) throw new Error('Concurrent replay repair pending; recovery files retained.');
        await ensureReplayArchived(winner, broadcastId);
        await linkCanonicalReplay(broadcastId, winner._id);
        await fs.rm(finalPath, { force: true }).catch(() => null);
        return { status: 'ready', audioId: String(winner._id), duplicate: true };
      }
    } else {
      audio = await Audio.create({
        title,
        description: String(broadcast.description || '').slice(0, 2000),
        artist: broadcastCreatorId,
        sourceBroadcast: broadcast._id,
        fileKey,
        genre: 'Other',
        tags: [
          'live-recording', 'broadcast',
          fallbackToWav ? 'server-wav-fallback' : 'server-mp3',
          ...(replaySource === 'server-segments' ? ['reconstructed-server-segments'] : []),
        ],
        isPublic: false,
        visibility: 'private',
        publicationStatus: 'draft',
        ...media,
      });
    }
  } catch (error) {
    if (error?.code === 11000) {
      const winner = await Audio.findOne({ fileKey })
        .select('_id filename fileSize mimeType storage cloudKey isDeleted');
      if (winner && await savedReplayFileAvailable(winner)) {
        await fs.rm(finalPath, { force: true }).catch(() => null);
        await ensureReplayArchived(winner, broadcastId);
        await linkCanonicalReplay(broadcastId, winner._id);
        return { status: 'ready', audioId: String(winner._id), duplicate: true };
      }
      // Keep the successfully assembled file and source recovery chunks when
      // another worker won the DB uniqueness race with a missing/corrupt file.
      // Never advertise that winning row as a successfully saved recording.
      if (winner) {
        throw new Error('Canonical replay row exists but its recording file is unavailable; recovery files retained.');
      }
    }
    await fs.rm(finalPath, { force: true }).catch(() => null);
    throw error;
  }

  // MongoDB must confirm the durable replay association before any cleanup.
  // If the database is down, the immutable MP3 and source segments remain;
  // the existing Audio document is reconciled on the next job attempt.
  await linkCanonicalReplay(broadcastId, audio._id, replaySource);

  await ensureReplayArchived(audio, broadcastId);

  // Chunk lifecycle: transcription owns chunk files while it is configured
  // (it consumes them itself). Only unconfigured deployments clean up here,
  // and only after the canonical MP3 is persisted above.
  await cleanupReplaySources(broadcastId, chunks);

  return {
    status: 'ready',
    audioId: String(audio._id),
    duplicate: false,
    source: replaySource,
    format: extension,
    cloud: Boolean(audio.cloudKey),
  };
}

export default { finalizeBroadcastReplay, isRealMp3Bytes };
