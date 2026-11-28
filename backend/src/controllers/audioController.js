import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import Audio from '../models/Audio.js';
import Playlist from '../models/Playlist.js';
import Broadcast from '../models/Broadcast.js';
import SavedMoment from '../models/SavedMoment.js';
import TranscriptSegment from '../models/TranscriptSegment.js';
import Follow from '../models/Follow.js';
import User from '../models/User.js';
import { createNotification } from './notificationController.js';
import { createGeneratedAudioCover } from '../utils/audioCover.js';
import { extractEmbeddedAudioArtwork } from '../services/embeddedAudioArtwork.js';
import { canAccessReplayAudio } from '../services/assetAccessService.js';
import { archiveRecordingAudio, getCloudObject } from '../services/audioArchiveService.js';
import {
  DEFAULT_WAVEFORM_POINTS,
  WAVEFORM_VERSION,
  generateAudioWaveform,
  trimAudioFile,
} from '../services/audioTrimService.js';
import { sendGeneratedCover } from '../utils/generatedCoverResponse.js';

const safeDuration = (value) => {
  const duration = Number(value);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
};

export const canonicalUploadedAudioMime = (file = {}) => {
  const extension = path.extname(String(file.originalname || file.filename || '')).toLowerCase();
  const byExtension = {
    '.mp3': 'audio/mpeg',
    '.mpeg': 'audio/mpeg',
    '.mpga': 'audio/mpeg',
    '.mp2': 'audio/mpeg',
    '.mpa': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.flac': 'audio/flac',
    '.webm': 'audio/webm',
    '.weba': 'audio/webm',
  };
  return byExtension[extension] || String(file.mimetype || '').toLowerCase() || 'application/octet-stream';
};

const creatorDisplayName = (user) =>
  user?.creatorProfile?.artistName ||
  user?.creatorProfile?.organizationName ||
  user?.displayName ||
  user?.username ||
  'Echoo Creator';

const activeCreatorIds = () =>
  User.distinct('_id', {
    userType: 'creator',
    isActive: true,
  });

export async function getAudioCover(req, res, next) {
  try {
    const audio = await Audio.findOne({
      _id: req.params.id,
      isDeleted: false,
      isPublic: true,
    }).select('coverArt');

    if (!audio || !sendGeneratedCover(res, audio.coverArt)) {
      return res.status(404).json({
        error: { code: 'COVER_NOT_FOUND', message: 'Audio cover not found' },
      });
    }

    return undefined;
  } catch (error) {
    return next(error);
  }
}

const safeLocalMediaPath = (folder, filename) => {
  const basename = path.basename(String(filename || ''));
  if (!basename) return null;
  return path.join(process.cwd(), 'uploads', folder, basename);
};

const removeLocalFile = async (absolutePath) => {
  if (!absolutePath) return;
  try {
    await fs.promises.unlink(absolutePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('Audio media cleanup warning:', error?.message || error);
    }
  }
};

const materializeTrimSource = async (audio) => {
  const originalFilename = path.basename(String(audio?.filename || audio?.fileKey || ''));
  if (!originalFilename) {
    const error = new Error('This recording is missing its stored media filename.');
    error.status = 404;
    error.code = 'AUDIO_FILE_MISSING';
    throw error;
  }

  const localPath = safeLocalMediaPath('audio', originalFilename);
  const localStat = await fs.promises.stat(localPath).catch(() => null);
  if (localStat?.isFile() && localStat.size > 0) {
    return { sourcePath: localPath, cleanup: async () => {} };
  }

  if (audio?.storage !== 'cloud' || !audio?.cloudKey) {
    const error = new Error('The recording file is missing from this Echoo server.');
    error.status = 404;
    error.code = 'AUDIO_FILE_MISSING';
    throw error;
  }

  const extension = path.extname(originalFilename) || '.mp3';
  const temporaryPath = safeLocalMediaPath(
    'audio',
    `.trim-source-${String(audio._id)}-${randomUUID()}${extension}`
  );
  const cloud = await getCloudObject(audio.cloudKey);
  if (!cloud?.Body) {
    const error = new Error('Echoo could not read the archived recording for trimming.');
    error.status = 502;
    error.code = 'CLOUD_AUDIO_UNAVAILABLE';
    throw error;
  }

  try {
    if (typeof cloud.Body.pipe === 'function') {
      await pipeline(cloud.Body, fs.createWriteStream(temporaryPath));
    } else if (typeof cloud.Body.transformToByteArray === 'function') {
      const bytes = await cloud.Body.transformToByteArray();
      await fs.promises.writeFile(temporaryPath, Buffer.from(bytes));
    } else {
      throw new Error('Unsupported cloud audio response body.');
    }
  } catch (error) {
    await removeLocalFile(temporaryPath);
    const wrapped = new Error(error?.message || 'Echoo could not download the archived recording for trimming.');
    wrapped.status = 502;
    wrapped.code = 'CLOUD_AUDIO_UNAVAILABLE';
    throw wrapped;
  }

  return {
    sourcePath: temporaryPath,
    cleanup: async () => removeLocalFile(temporaryPath),
  };
};


const waveformJobs = new Map();
const waveformFailures = new Map();
const WAVEFORM_FAILURE_TTL_MS = 15_000;

const cachedWaveformFor = (audio) => {
  const cached = audio?.waveform;
  if (!cached || Number(cached.version) !== WAVEFORM_VERSION) return null;
  if (Number(cached.fileSize) !== Number(audio.fileSize)) return null;
  if (!Array.isArray(cached.points) || cached.points.length !== DEFAULT_WAVEFORM_POINTS) return null;
  const duration = Number(cached.duration) || Number(audio.duration) || 0;
  if (!(duration > 0)) return null;
  return {
    status: 'ready',
    duration,
    points: cached.points.map((value) => Math.max(0, Math.min(1, Number(value) || 0))),
    generatedAt: cached.generatedAt || null,
    cached: true,
  };
};

const buildAndCacheWaveform = async (audio) => {
  let cleanup = async () => {};
  try {
    const source = await materializeTrimSource(audio);
    cleanup = source.cleanup;
    const waveform = await generateAudioWaveform({
      sourcePath: source.sourcePath,
      sourceDuration: audio.duration,
      points: DEFAULT_WAVEFORM_POINTS,
    });

    audio.waveform = {
      version: waveform.version,
      duration: waveform.duration,
      fileSize: Number(audio.fileSize) || 0,
      points: waveform.points,
      generatedAt: new Date(),
    };
    if (!(Number(audio.duration) > 0)) audio.duration = waveform.duration;
    await audio.save();

    return {
      status: 'ready',
      duration: waveform.duration,
      points: waveform.points,
      generatedAt: audio.waveform.generatedAt,
      cached: false,
    };
  } finally {
    await cleanup().catch(() => {});
  }
};

const trimmedOriginalName = (audio, extension) => {
  const original = path.basename(String(audio?.originalName || audio?.title || 'Echoo recording'));
  const originalExtension = path.extname(original);
  const stem = path.basename(original, originalExtension || undefined)
    .replace(/[\\/:*?"<>|]+/g, '-')
    .trim()
    .slice(0, 140) || 'Echoo recording';
  return `${stem} - Trimmed${extension || originalExtension || '.mp3'}`;
};

const removeIncomingUploadFiles = async (audioFile, coverFile) => {
  await Promise.all([
    removeLocalFile(audioFile?.path),
    removeLocalFile(coverFile?.path),
  ]);
};

const populatedAudioById = (id) => Audio.findById(id)
  .populate(
    'artist',
    'username displayName avatar creatorProfile.artistName creatorProfile.organizationName userType'
  )
  .populate(
    'sourceBroadcast',
    'title description startedAt endedAt station creator assetStatus assetVisibility generatedHighlights generatedChapters'
  );

const reconcileExistingReplay = async ({ sourceBroadcast, existingAudio, audioFile, coverFile, req, res }) => {
  await removeIncomingUploadFiles(audioFile, coverFile);
  await Broadcast.updateOne(
    { _id: sourceBroadcast._id },
    {
      $set: {
        replayAudio: existingAudio._id,
        replayAudioId: existingAudio._id,
        replayStatus: 'ready',
        recordingUrl: String(existingAudio._id),
        'assetStatus.audio': 'ready',
        'assetVisibility.audio': existingAudio.visibility || 'private',
      },
    }
  );
  await Promise.all([
    TranscriptSegment.updateMany(
      { broadcastId: sourceBroadcast._id, isFinal: true, audioId: null },
      { $set: { audioId: existingAudio._id } }
    ),
    SavedMoment.updateMany(
      { broadcastId: sourceBroadcast._id, audioId: null },
      { $set: { audioId: existingAudio._id } }
    ),
  ]);
  req.audioUploadCommitted = true;
  const responseAudio = await populatedAudioById(existingAudio._id).catch(() => existingAudio);
  return res.status(200).json({
    data: responseAudio || existingAudio,
    reconciled: true,
    timestamp: new Date().toISOString(),
  });
};

export async function notifyFollowersOfRelease(creator, audio) {
  if (!audio?.isPublic) return;

  try {
    const relationships = await Follow.find({
      following: creator._id,
      status: 'accepted',
    }).select('follower');

    const followerIds = relationships.map((item) => item.follower).filter(Boolean);
    if (!followerIds.length) return;

    const recipients = await User.find({
      _id: { $in: followerIds },
      isActive: true,
      'preferences.notifications.newReleases': { $ne: false },
    }).select('_id');

    const creatorName = creatorDisplayName(creator);

    await Promise.all(
      recipients.map((recipient) =>
        createNotification(
          recipient._id,
          'new_release',
          `New audio from ${creatorName}`.slice(0, 200),
          `${audio.title} is now available to listen to on Echoo.`.slice(0, 500),
          `/listen/creator/${creator._id}`,
          {
            creatorId: String(creator._id),
            audioId: String(audio._id),
          }
        )
      )
    );
  } catch (error) {
    console.warn('New release notifications:', error.message);
  }
}

export async function uploadAudio(req, res, next) {
  try {
    const audioFile = req.files?.audio?.[0] || req.file || null;
    const coverFile = req.files?.cover?.[0] || null;

    if (!audioFile) {
      return res.status(400).json({
        error: { code: 'NO_FILE', message: 'No audio file uploaded' },
      });
    }

    const { title, description, genre, tags, isPublic, duration, broadcastId } = req.body;
    const cleanTitle = String(title || audioFile.originalname || 'Untitled Audio').trim();
    const cleanGenre = genre || 'Other';

    let parsedTags = [];
    if (tags) {
      try {
        parsedTags = JSON.parse(tags);
      } catch {
        parsedTags = String(tags)
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean);
      }
    }

    if (!Array.isArray(parsedTags)) parsedTags = [];

    let coverArt;
    let coverArtMode;
    let coverArtVariant = 0;

    let sourceBroadcast = null;
    if (broadcastId) {
      if (!mongoose.isValidObjectId(broadcastId)) {
        const error = new Error('Invalid broadcast ID');
        error.status = 400;
        error.code = 'INVALID_BROADCAST_ID';
        throw error;
      }
      sourceBroadcast = await Broadcast.findOne({
        _id: broadcastId,
        creator: req.userId,
        isDeleted: false,
        status: 'completed',
      });
      if (!sourceBroadcast) {
        const error = new Error('The completed broadcast could not be linked to this replay.');
        error.status = 409;
        error.code = 'BROADCAST_NOT_READY_FOR_REPLAY';
        throw error;
      }

      // The broadcast ID is the replay idempotency key. A client may retry
      // after the server committed an upload but its response was lost; in
      // that case discard the retry bytes and return the canonical replay.
      const existingReplay = await Audio.findOne({
        sourceBroadcast: sourceBroadcast._id,
        artist: req.userId,
        isDeleted: false,
      });
      if (existingReplay) {
        return await reconcileExistingReplay({
          sourceBroadcast,
          existingAudio: existingReplay,
          audioFile,
          coverFile,
          req,
          res,
        });
      }
    }

    if (coverFile?.filename) {
      coverArt = `/uploads/audio-covers/${coverFile.filename}`;
      coverArtMode = 'uploaded';
    } else {
      const embeddedArtwork = await extractEmbeddedAudioArtwork(audioFile.path);
      if (embeddedArtwork) {
        coverArt = embeddedArtwork.coverArt;
        coverArtMode = 'uploaded';
        req.extractedCoverPath = embeddedArtwork.path;
      } else {
        const generated = createGeneratedAudioCover({
          title: cleanTitle,
          artistName: creatorDisplayName(req.user),
          genre: cleanGenre,
        });
        coverArt = generated.dataUrl;
        coverArtMode = 'generated';
        coverArtVariant = generated.variant;
      }
    }

    const audio = new Audio({
      title: cleanTitle,
      description: description || '',
      artist: req.userId,
      filename: audioFile.filename,
      originalName: audioFile.originalname,
      fileSize: audioFile.size,
      fileUrl: `/uploads/audio/${audioFile.filename}`,
      fileKey: audioFile.filename,
      mimeType: canonicalUploadedAudioMime(audioFile),
      duration: safeDuration(duration),
      coverArt,
      coverArtMode,
      coverArtVariant,
      genre: cleanGenre,
      tags: parsedTags,
      isPublic: sourceBroadcast ? false : (isPublic === 'true' || isPublic === true),
      visibility: sourceBroadcast ? 'private' : ((isPublic === 'true' || isPublic === true) ? 'public' : 'private'),
      publicationStatus: sourceBroadcast ? 'draft' : ((isPublic === 'true' || isPublic === true) ? 'published' : 'draft'),
      publishedAt: sourceBroadcast ? null : ((isPublic === 'true' || isPublic === true) ? new Date() : null),
      sourceBroadcast: sourceBroadcast?._id || null,
    });

    try {
      await audio.save();
    } catch (saveError) {
      if (sourceBroadcast && saveError?.code === 11000) {
        const existingReplay = await Audio.findOne({
          sourceBroadcast: sourceBroadcast._id,
          artist: req.userId,
          isDeleted: false,
        });
        if (existingReplay) {
          return await reconcileExistingReplay({
            sourceBroadcast,
            existingAudio: existingReplay,
            audioFile,
            coverFile,
            req,
            res,
          });
        }
      }
      throw saveError;
    }

    if (sourceBroadcast) {
      const previousReplayAudio = sourceBroadcast.replayAudio || null;
      const previousRecordingUrl = sourceBroadcast.recordingUrl || null;
      try {
        if (previousReplayAudio) {
          const error = new Error('This broadcast already has a replay recording.');
          error.status = 409;
          error.code = 'REPLAY_ALREADY_EXISTS';
          throw error;
        }
        sourceBroadcast.replayAudio = audio._id;
        sourceBroadcast.replayAudioId = audio._id;
        sourceBroadcast.replayStatus = 'ready';
        sourceBroadcast.recordingUrl = String(audio._id);
        sourceBroadcast.assetStatus.audio = 'ready';
        sourceBroadcast.assetVisibility.audio = 'private';
        await sourceBroadcast.save();
        await TranscriptSegment.updateMany(
          { broadcastId: sourceBroadcast._id, isFinal: true },
          { $set: { audioId: audio._id } }
        );
        await SavedMoment.updateMany(
          { broadcastId: sourceBroadcast._id, audioId: null },
          { $set: { audioId: audio._id } }
        );
        req.app.get('io')?.to(`broadcast:${sourceBroadcast._id}:creator`).emit('replay:ready', {
          broadcastId: String(sourceBroadcast._id),
          audioId: String(audio._id),
        });
      } catch (linkError) {
        await Broadcast.updateOne(
          { _id: sourceBroadcast._id, replayAudio: audio._id },
          {
            $set: {
              replayAudio: previousReplayAudio,
              replayAudioId: previousReplayAudio,
              replayStatus: previousReplayAudio ? 'ready' : 'pending',
              recordingUrl: previousRecordingUrl,
            },
          }
        ).catch(() => null);
        await TranscriptSegment.updateMany(
          { broadcastId: sourceBroadcast._id, audioId: audio._id },
          { $set: { audioId: previousReplayAudio } }
        ).catch(() => null);
        await SavedMoment.updateMany(
          { broadcastId: sourceBroadcast._id, audioId: audio._id },
          { $set: { audioId: previousReplayAudio } }
        ).catch(() => null);
        await Audio.deleteOne({ _id: audio._id }).catch(() => {});
        throw linkError;
      }
    }

    if (audio.isPublic) {
      req.app.get('io')?.emit('catalog:changed', {
        entity: 'audio',
        action: 'published',
        audioId: String(audio._id),
      });
    }

    // Replay recordings (and only replays — uploaded music keeps its original
    // encoding): normalise the giant WAV master to MP3 automatically
    // (server canonical copy; cloud upload too when S3 is configured).
    // Best-effort by contract — failures keep the local file and never fail
    // the upload. Runs before the committed flag so the saved doc already
    // carries the final fileUrl/fileSize.
    if (sourceBroadcast && audioFile?.path) {
      await archiveRecordingAudio({ audio, localPath: audioFile.path });
    }
    // From this point the media bytes and Mongo record belong together. The
    // upload error middleware must not delete files merely because a secondary
    // populate/notification step failed after the authoritative save.
    req.audioUploadCommitted = true;

    await notifyFollowersOfRelease(req.user, audio);

    let responseAudio = audio;
    try {
      responseAudio = await populatedAudioById(audio._id) || audio;
    } catch (populateError) {
      console.warn(
        'Audio upload populate warning:',
        populateError?.message || populateError
      );
    }

    return res.status(201).json({
      data: responseAudio,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Upload error:', error);
    next(error);
  }
}

export async function getAudio(req, res, next) {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 20;
    const skip = (page - 1) * limit;

    // This route is intentionally public discovery. It must never become a way
    // to enumerate unpublished Creator Audio by omitting ?public=true.
    const filter = {
      isDeleted: false,
      isPublic: true,
    };

    if (req.query.genre) filter.genre = req.query.genre;
    if (req.query.search) filter.$text = { $search: req.query.search };
    if (req.query.userId) {
      filter.artist = req.query.userId;
    } else {
      filter.artist = { $in: await activeCreatorIds() };
    }

    const audio = await Audio.find(filter)
      .populate(
        'artist',
        'username displayName avatar creatorProfile.artistName creatorProfile.organizationName userType'
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const audioIds = audio.map((track) => String(track._id));
    const collectionByTrack = new Map();
    if (audioIds.length) {
      const audioIdSet = new Set(audioIds);
      const collections = await Playlist.find({
        mode: 'series',
        isDeleted: false,
        isPublic: true,
        'tracks.trackId': { $in: audioIds },
      })
        .select('_id name tracks.trackId updatedAt')
        .sort({ updatedAt: -1 })
        .lean();

      for (const collection of collections) {
        for (const entry of collection.tracks || []) {
          const trackId = String(entry?.trackId || '');
          if (!audioIdSet.has(trackId) || collectionByTrack.has(trackId)) continue;
          collectionByTrack.set(trackId, {
            id: String(collection._id),
            name: collection.name,
          });
        }
      }
    }

    const audioWithCollection = audio.map((track) => {
      const plain = track.toObject ? track.toObject({ getters: true }) : { ...track };
      const collection = collectionByTrack.get(String(track._id));
      return collection
        ? {
            ...plain,
            collectionId: collection.id,
            collectionName: collection.name,
          }
        : plain;
    });

    const total = await Audio.countDocuments(filter);

    return res.status(200).json({
      data: audioWithCollection,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
}

export async function getAudioById(req, res, next) {
  try {
    const audio = await Audio.findById(req.params.id)
      .populate(
        'artist',
        'username displayName bio avatar creatorProfile.artistName creatorProfile.organizationName userType'
      )
      .populate({
        path: 'sourceBroadcast',
        select: 'title description startedAt endedAt station creator listenerCount peakListeners assetStatus assetVisibility generatedHighlights generatedChapters',
        populate: { path: 'station', select: 'name category coverArt' },
      });

    if (!audio || audio.isDeleted) {
      return res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'Audio not found' },
      });
    }

    if (!await canAccessReplayAudio(audio, req.userId)) {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'You do not have access to this audio' },
      });
    }

    return res.status(200).json({
      data: audio,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
}

export async function downloadAudio(req, res, next) {
  try {
    const audio = await Audio.findById(req.params.id);

    if (!audio || audio.isDeleted) {
      return res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'Audio not found' },
      });
    }

    const isOwner = audio.artist.toString() === req.userId.toString();
    if (!audio.isPublic && !isOwner) {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'You do not have access to this audio' },
      });
    }

    const storedFilename = path.basename(String(audio.filename || audio.fileKey || ''));
    const absolutePath = path.join(process.cwd(), 'uploads', 'audio', storedFilename);

    if (!storedFilename || !fs.existsSync(absolutePath)) {
      return res.status(404).json({
        error: {
          code: 'AUDIO_FILE_MISSING',
          message: 'The audio record exists, but its local media file is missing on this backend.',
        },
      });
    }

    // The download endpoint serves the exact stored bytes. Echoo does not
    // decode, normalize, recompress or transcode audio during a download.
    res.setHeader('Cache-Control', 'private, no-transform');
    if (audio.mimeType) res.setHeader('Content-Type', audio.mimeType);

    return res.download(
      absolutePath,
      audio.originalName || storedFilename,
      (downloadError) => {
        if (downloadError && !res.headersSent) next(downloadError);
      }
    );
  } catch (error) {
    next(error);
  }
}

export async function updateAudio(req, res, next) {
  try {
    const { title, description, genre, tags, isPublic } = req.body;

    const audio = await Audio.findById(req.params.id);
    if (!audio || audio.isDeleted) {
      return res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'Audio not found' },
      });
    }

    if (audio.artist.toString() !== req.userId.toString()) {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'You do not own this audio' },
      });
    }

    const wasPublic = Boolean(audio.isPublic);
    const titleChanged = title && String(title).trim() !== audio.title;
    const genreChanged = genre && genre !== audio.genre;

    if (title) audio.title = String(title).trim();
    if (description !== undefined) audio.description = description;
    if (genre) audio.genre = genre;
    if (tags) {
      if (typeof tags === 'string') {
        audio.tags = tags.split(',').map((tag) => tag.trim()).filter(Boolean);
      } else if (Array.isArray(tags)) {
        audio.tags = tags;
      }
    }
    if (isPublic !== undefined) audio.setPublicPublication(isPublic);

    if ((titleChanged || genreChanged) && audio.coverArtMode !== 'uploaded') {
      const generated = createGeneratedAudioCover({
        title: audio.title,
        artistName: creatorDisplayName(req.user),
        genre: audio.genre,
        variant: audio.coverArtVariant,
      });
      audio.coverArt = generated.dataUrl;
      audio.coverArtMode = 'generated';
      audio.coverArtVariant = generated.variant;
    }

    await audio.save();

    if (!wasPublic && audio.isPublic) {
      await notifyFollowersOfRelease(req.user, audio);
    }

    return res.status(200).json({
      data: audio,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
}


export async function getAudioWaveform(req, res, next) {
  try {
    const audio = await Audio.findOne({ _id: req.params.id, isDeleted: false })
      .select('+waveform');
    if (!audio) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Audio not found' } });
    }
    if (String(audio.artist) !== String(req.userId)) {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You do not own this audio' } });
    }

    const cached = cachedWaveformFor(audio);
    if (cached) {
      return res.status(200).json({
        data: cached,
        timestamp: new Date().toISOString(),
      });
    }

    const key = String(audio._id);
    const recentFailure = waveformFailures.get(key);
    if (recentFailure && Date.now() - recentFailure.at < WAVEFORM_FAILURE_TTL_MS) {
      const error = new Error(recentFailure.message || 'Echoo could not prepare this recording waveform.');
      error.status = recentFailure.status || 422;
      error.code = recentFailure.code || 'WAVEFORM_PROCESSING_FAILED';
      throw error;
    }
    if (recentFailure) waveformFailures.delete(key);

    if (!waveformJobs.has(key)) {
      const job = buildAndCacheWaveform(audio)
        .catch((error) => {
          waveformFailures.set(key, {
            at: Date.now(),
            status: error?.status || 422,
            code: error?.code || 'WAVEFORM_PROCESSING_FAILED',
            message: error?.message || 'Echoo could not prepare this recording waveform.',
          });
          console.warn('[audio-waveform] generation failed:', key, error?.message || error);
        })
        .finally(() => {
          waveformJobs.delete(key);
        });
      waveformJobs.set(key, job);
    }

    return res.status(202).json({
      data: {
        status: 'processing',
        retryAfterMs: 1500,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return next(error);
  }
}

export async function trimAudio(req, res, next) {
  let outputPath = '';
  let cleanupSource = async () => {};
  try {
    const audio = await Audio.findOne({ _id: req.params.id, isDeleted: false });
    if (!audio) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Audio not found' } });
    }
    if (String(audio.artist) !== String(req.userId)) {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You do not own this audio' } });
    }

    const source = await materializeTrimSource(audio);
    cleanupSource = source.cleanup;

    const outputDirectory = path.join(process.cwd(), 'uploads', 'audio');
    const result = await trimAudioFile({
      sourcePath: source.sourcePath,
      startSeconds: req.body?.startSeconds,
      endSeconds: req.body?.endSeconds,
      sourceDuration: audio.duration,
      outputDirectory,
    });
    outputPath = result.outputPath;

    // Trimming is intentionally non-destructive. The source recording remains
    // untouched and the selected range becomes a separate private draft in
    // Recordings. This also avoids uploading a giant client-side WAV.
    const extension = path.extname(result.outputFilename) || path.extname(audio.filename || '') || '.mp3';
    const copy = await Audio.create({
      title: `${String(audio.title || 'Echoo recording').trim()} (trimmed)`,
      description: audio.description || '',
      artist: audio.artist,
      sourceBroadcast: null,
      filename: result.outputFilename,
      originalName: trimmedOriginalName(audio, extension),
      fileSize: result.fileSize,
      fileUrl: `/uploads/audio/${result.outputFilename}`,
      fileKey: result.outputFilename,
      storage: 'local',
      mimeType: audio.mimeType || (extension === '.mp3' ? 'audio/mpeg' : 'application/octet-stream'),
      duration: result.duration,
      lastTrim: {
        startSeconds: result.range.start,
        endSeconds: result.range.end,
        sourceDuration: Number(audio.duration) || null,
        trimmedAt: new Date(),
      },
      coverArt: audio.coverArt || null,
      coverArtMode: audio.coverArtMode || 'generated',
      coverArtVariant: Number(audio.coverArtVariant) || 0,
      genre: audio.genre || 'Other',
      tags: [...new Set([...(Array.isArray(audio.tags) ? audio.tags : []), 'trimmed-copy'])].slice(0, 20),
      isPublic: false,
      visibility: 'private',
      publicationStatus: 'draft',
    });

    outputPath = '';
    await cleanupSource();
    cleanupSource = async () => {};

    return res.status(201).json({
      data: copy,
      processing: 'server',
      sourcePreserved: true,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    if (outputPath) await removeLocalFile(outputPath);
    await cleanupSource().catch(() => {});
    return next(error);
  }
}

export async function deleteAudio(req, res, next) {
  try {
    const audio = await Audio.findById(req.params.id);
    if (!audio || audio.isDeleted) {
      return res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'Audio not found' },
      });
    }

    if (audio.artist.toString() !== req.userId.toString()) {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'You do not own this audio' },
      });
    }

    audio.isDeleted = true;
    await audio.save();

    // Collections retain references, never copies. Remove a deleted recording
    // from every ordered collection without touching either collection itself.
    const affectedCollections = await Playlist.find({ 'tracks.trackId': audio._id });
    await Promise.all(affectedCollections.map(async (collection) => {
      collection.tracks = collection.tracks.filter(
        (entry) => String(entry.trackId) !== String(audio._id)
      );
      collection.trackCount = collection.tracks.length;
      await collection.save();
    }));

    const audioPath = safeLocalMediaPath(
      'audio',
      audio.filename || audio.fileKey
    );
    const coverPath =
      audio.coverArtMode === 'uploaded' && String(audio.coverArt || '').startsWith('/uploads/audio-covers/')
        ? safeLocalMediaPath('audio-covers', path.basename(audio.coverArt))
        : null;

    // Once the logical delete is durable, remove backing bytes best-effort.
    // Private object storage is cleaned as well so an already-issued signed
    // URL cannot keep serving a recording after the object itself is deleted.
    const cloudCleanup = audio.storage === 'cloud' && audio.cloudKey
      ? import('../services/audioArchiveService.js')
          .then(({ deleteCloudObject }) => deleteCloudObject(audio.cloudKey))
          .catch((cloudError) => {
            console.warn('[audio-delete] cloud cleanup warning:', cloudError?.message || cloudError);
          })
      : Promise.resolve();

    await Promise.all([
      removeLocalFile(audioPath),
      removeLocalFile(coverPath),
      cloudCleanup,
    ]);

    return res.status(200).json({
      data: { message: 'Audio deleted successfully' },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
}

export async function incrementPlays(req, res, next) {
  try {
    const audio = await Audio.findOne({
      _id: req.params.id,
      isDeleted: false,
      isPublic: true,
    });

    if (!audio) {
      return res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'Audio not found' },
      });
    }

    await audio.incrementPlays();

    return res.status(200).json({
      data: { playCount: audio.playCount },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
}

export async function toggleLike(req, res, next) {
  try {
    const audio = await Audio.findOne({
      _id: req.params.id,
      isDeleted: false,
      isPublic: true,
    });

    if (!audio) {
      return res.status(404).json({
        error: { code: 'NOT_FOUND', message: 'Audio not found' },
      });
    }

    await audio.incrementLikes();

    return res.status(200).json({
      data: { likeCount: audio.likeCount },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
}
