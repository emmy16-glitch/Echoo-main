import audioService from './audioService.js';
import {
  DEFAULT_LOCAL_MP3_BITRATE_KBPS,
  encodeLocalWavToMp3,
} from './localRecordingTranscode.js';

// Library folder name used by the desktop app. Browsers cannot silently
// create ~/Desktop/<name>; their save picker opens at the Desktop and suggests
// the filename only. The Electron app can create/use Echoo Recordings itself.
export const ECHOO_RECORDINGS_LIBRARY = 'Echoo Recordings';

export const RECORDING_PC_FORMATS = [
  { id: 'mp3', label: 'MP3', hint: 'Recommended · local 320 kbps copy' },
  { id: 'opus', label: 'Opus', hint: 'Compressed local master when available' },
  { id: 'wav', label: 'WAV', hint: 'Lossless local master for editing' },
];

export const cleanRecordingBase = (title = 'Echoo live recording') =>
  String(title || 'Echoo live recording')
    .trim()
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'Echoo-live-recording';

const cleanHumanSegment = (value = '') =>
  String(value || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\s*-\s*/g, ' - ')
    .slice(0, 64)
    .trim();

export const formatRecordingDateStamp = (value = Date.now()) => {
  const date = new Date(value || Date.now());
  const safe = Number.isNaN(date.getTime()) ? new Date() : date;
  const pad = (part) => String(part).padStart(2, '0');
  return `${safe.getFullYear()}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())} ${pad(safe.getHours())}-${pad(safe.getMinutes())}`;
};

export const buildRecordingFilename = ({
  title = 'Live broadcast',
  channelName = '',
  startedAt = null,
  format = 'mp3',
} = {}) => {
  const extension = format === 'wav' ? 'wav' : format === 'opus' ? 'opus' : 'mp3';
  const channel = cleanHumanSegment(channelName);
  const recordingTitle = cleanHumanSegment(title) || 'Live broadcast';
  const parts = ['Echoo'];
  if (channel && channel.toLowerCase() !== recordingTitle.toLowerCase()) parts.push(channel);
  parts.push(recordingTitle, formatRecordingDateStamp(startedAt || Date.now()));
  return `${parts.join(' - ')}.${extension}`;
};

const isDesktopBridge = () =>
  typeof window !== 'undefined' && window.echooDesktop?.isDesktop === true;

const sourceMime = (blob) => String(blob?.type || '').toLowerCase();
const isWavMaster = (blob) => Boolean(blob?.size && sourceMime(blob).includes('wav'));

export const downloadViaAnchor = async (blob, filename) => {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
};

export const isLikelyPc = () => {
  if (isDesktopBridge()) return true;
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const mobileUa = /android|iphone|ipad|ipod|mobile/i.test(String(navigator.userAgent || ''));
  if (mobileUa) return false;
  return window.innerWidth >= 768 || Boolean(window.matchMedia?.('(pointer: fine)')?.matches);
};


export const prepareAutomaticLocalCopyDestination = ({
  title = 'Live broadcast',
  format = 'mp3',
  channelName = '',
  startedAt = null,
} = {}) => {
  const choice = format === 'wav' ? 'wav' : 'mp3';
  if (isDesktopBridge()) {
    return Promise.resolve({ mode: 'desktop-auto', format: choice });
  }
  if (
    !isLikelyPc() ||
    typeof window === 'undefined' ||
    typeof window.showSaveFilePicker !== 'function'
  ) {
    return Promise.resolve({
      mode: 'explicit-save-required',
      format: choice,
    });
  }

  const filename = buildRecordingFilename({
    title,
    channelName,
    startedAt,
    format: choice,
  });
  const mimeType = choice === 'wav' ? 'audio/wav' : 'audio/mpeg';

  // IMPORTANT: showSaveFilePicker is invoked immediately from the End
  // Broadcast click stack. We intentionally do not await any network,
  // LiveKit, OPFS or encoder work before requesting the handle.
  try {
    const picker = window.showSaveFilePicker({
      suggestedName: filename,
      startIn: 'desktop',
      types: [
        {
          description: choice === 'wav' ? 'WAV audio' : 'MP3 audio',
          accept: { [mimeType]: [`.${choice}`] },
        },
      ],
    });
    return Promise.resolve(picker).then(
      (handle) => ({
        mode: 'file-picker',
        format: choice,
        filename,
        mimeType,
        handle,
      }),
      (error) => ({
        mode: error?.name === 'AbortError' ? 'cancelled' : 'explicit-save-required',
        format: choice,
        filename,
        error: error?.message || String(error || ''),
      })
    );
  } catch (error) {
    return Promise.resolve({
      mode: error?.name === 'AbortError' ? 'cancelled' : 'explicit-save-required',
      format: choice,
      filename,
      error: error?.message || String(error || ''),
    });
  }
};

const tryMobileShare = async ({ blob, filename, mimeType }) => {
  if (
    isLikelyPc() ||
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof File === 'undefined'
  ) return null;

  const file = new File([blob], filename, { type: mimeType });
  const payload = { files: [file], title: 'Save Echoo recording' };
  if (typeof navigator.canShare === 'function' && !navigator.canShare(payload)) return null;

  try {
    await navigator.share(payload);
    return {
      saved: true,
      filename,
      destination: 'mobile-share-sheet',
      deviceKind: 'mobile',
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { saved: false, cancelled: true, filename, deviceKind: 'mobile' };
    }
    return null;
  }
};

// A server replay can be hundreds of megabytes. Readiness checks must never
// download the media body, and normal device downloads must never materialize
// the whole replay as a JavaScript Blob.
export const prepareServerRecordingDownload = async (audioId) => {
  const { downloadUrl } = await audioService.getStreamUrl(audioId);
  if (!downloadUrl) throw new Error('Server MP3 is not ready yet. Try again in a few seconds.');

  const response = await fetch(downloadUrl, {
    method: 'HEAD',
    credentials: 'omit',
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Server MP3 is not ready yet. Try again in a few seconds.');

  const mimeType = String(response.headers.get('content-type') || '').toLowerCase();
  if (!(mimeType.includes('mpeg') || mimeType.includes('mp3'))) {
    throw new Error('Server MP3 is still being prepared. Try again in a few seconds.');
  }

  return {
    downloadUrl,
    mimeType: mimeType || 'audio/mpeg',
    contentLength: Math.max(0, Number(response.headers.get('content-length')) || 0),
  };
};

export const waitForServerMp3 = async (audioId, { attempts = 10, delayMs = 3000 } = {}) => {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await prepareServerRecordingDownload(audioId);
    } catch (error) {
      lastError = error;
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError || new Error('Server MP3 is not ready yet.');
};

// Kept only for older bounded callers. Large replays are intentionally refused
// here so a future call site cannot reintroduce the 200 MB+ in-memory Blob bug.
export const fetchServerRecordingBlob = async (audioId) => {
  const prepared = await prepareServerRecordingDownload(audioId);
  const maxCompatibilityBlobBytes = 64 * 1024 * 1024;
  if (prepared.contentLength > maxCompatibilityBlobBytes) {
    const error = new Error('This recording is too large for in-memory export. Use the direct Echoo download instead.');
    error.code = 'SERVER_RECORDING_STREAM_REQUIRED';
    throw error;
  }

  const response = await fetch(prepared.downloadUrl, {
    credentials: 'omit',
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Server MP3 is not ready yet. Try again in a few seconds.');
  if (!response.body?.getReader) {
    throw new Error('This browser cannot safely prepare an in-memory server recording.');
  }

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      loaded += value.byteLength;
      if (loaded > maxCompatibilityBlobBytes) {
        await reader.cancel('compatibility export size limit').catch(() => {});
        const error = new Error('This recording is too large for in-memory export. Use the direct Echoo download instead.');
        error.code = 'SERVER_RECORDING_STREAM_REQUIRED';
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }

  return new Blob(chunks, { type: prepared.mimeType || 'audio/mpeg' });
};

const startServerRecordingBrowserDownload = async ({ audioId, filename }) => {
  const prepared = await prepareServerRecordingDownload(audioId);
  const anchor = document.createElement('a');
  anchor.href = prepared.downloadUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  return {
    saved: false,
    downloadStarted: true,
    unverifiedDownload: true,
    filename,
    format: 'mp3',
    source: 'server-mp3-stream',
    destination: 'browser-downloads',
    deviceKind: isLikelyPc() ? 'computer' : 'mobile',
  };
};

const saveServerRecordingToDesktop = async ({
  audioId,
  filename,
  automatic = false,
  startedAt = null,
}) => {
  if (!isDesktopBridge()) return null;

  const bridge = window.echooDesktop;
  const chunked =
    typeof bridge.beginRecordingSave === 'function' &&
    typeof bridge.appendRecordingChunk === 'function' &&
    typeof bridge.finishRecordingSave === 'function' &&
    typeof bridge.abortRecordingSave === 'function';

  const prepared = await prepareServerRecordingDownload(audioId);

  if (!chunked) {
    if (prepared.contentLength > 128 * 1024 * 1024) {
      throw new Error('Update Echoo Desktop to save this large recording safely.');
    }
    const bytes = await fetchServerRecordingBlob(audioId);
    return saveDesktopBytes({
      bytes,
      filename,
      format: 'mp3',
      mimeType: 'audio/mpeg',
      automatic,
      startedAt,
    });
  }

  const response = await fetch(prepared.downloadUrl, {
    credentials: 'omit',
    cache: 'no-store',
  });
  if (!response.ok || !response.body?.getReader) {
    throw new Error('Echoo could not stream the server recording to this device.');
  }

  const started = await bridge.beginRecordingSave({
    filename,
    format: 'mp3',
    mimeType: 'audio/mpeg',
    automatic,
    startedAt: startedAt || null,
    totalBytes: prepared.contentLength || 0,
  });
  if (started?.cancelled) return { saved: false, cancelled: true, format: 'mp3' };
  if (!started?.started || !started?.sessionId) {
    throw new Error(started?.error || 'Desktop recording save could not start.');
  }

  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const result = await bridge.appendRecordingChunk(
        started.sessionId,
        value instanceof Uint8Array ? value : new Uint8Array(value)
      );
      if (!result?.written) {
        throw new Error(result?.error || 'Desktop recording chunk could not be written.');
      }
    }

    const finished = await bridge.finishRecordingSave(started.sessionId);
    if (!finished?.saved) throw new Error(finished?.error || 'Desktop recording save failed.');
    return {
      saved: true,
      filename,
      format: 'mp3',
      path: finished.path || started.path || '',
      source: 'server-mp3-stream',
      destination: ECHOO_RECORDINGS_LIBRARY,
    };
  } catch (error) {
    await bridge.abortRecordingSave(started.sessionId).catch(() => null);
    throw error;
  } finally {
    reader.releaseLock?.();
  }
};

const createLocalMp3 = async (blob, { onProgress = null, onChunk = null } = {}) => {
  if (!isWavMaster(blob)) {
    throw new Error('A local WAV safety master is required for server-independent MP3 saving.');
  }
  return encodeLocalWavToMp3({
    blob,
    bitrateKbps: DEFAULT_LOCAL_MP3_BITRATE_KBPS,
    onProgress,
    onChunk,
  });
};

const scheduleEncodedCleanup = (encoded, delayMs = 60_000) => {
  if (typeof encoded?.dispose !== 'function') return;
  window.setTimeout(() => {
    try {
      void Promise.resolve(encoded.dispose()).catch(() => {});
    } catch {
      // Best-effort cleanup; the source OPFS WAV remains the durable master.
    }
  }, delayMs);
};


const saveDesktopBytes = async ({
  bytes,
  filename,
  format,
  mimeType,
  automatic = false,
  startedAt = null,
}) => {
  if (!isDesktopBridge()) return null;
  const bridge = window.echooDesktop;

  const chunked =
    typeof bridge.beginRecordingSave === 'function' &&
    typeof bridge.appendRecordingChunk === 'function' &&
    typeof bridge.finishRecordingSave === 'function' &&
    typeof bridge.abortRecordingSave === 'function';

  if (chunked) {
    const started = await bridge.beginRecordingSave({
      filename,
      format,
      mimeType,
      automatic,
      startedAt: startedAt || null,
      totalBytes: Number(bytes?.size) || 0,
    });
    if (started?.cancelled) return { saved: false, cancelled: true, format };
    if (!started?.started || !started?.sessionId) {
      throw new Error(started?.error || 'Desktop recording save could not start.');
    }

    const sessionId = started.sessionId;
    try {
      const reader = bytes.stream().getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          const result = await bridge.appendRecordingChunk(
            sessionId,
            value instanceof Uint8Array ? value : new Uint8Array(value)
          );
          if (!result?.written) {
            throw new Error(result?.error || 'Desktop recording chunk could not be written.');
          }
        }
      } finally {
        reader.releaseLock?.();
      }

      const result = await bridge.finishRecordingSave(sessionId);
      if (!result?.saved) {
        throw new Error(result?.error || 'Desktop recording save failed.');
      }
      return {
        saved: true,
        filename,
        format,
        path: result.path || started.path || '',
        destination: ECHOO_RECORDINGS_LIBRARY,
      };
    } catch (error) {
      await bridge.abortRecordingSave(sessionId).catch(() => null);
      throw error;
    }
  }

  // Older installed desktop shells can still save bounded files through the
  // legacy bridge. Refuse to materialize a multi-GB Blob into one ArrayBuffer.
  if (typeof bridge.saveRecording !== 'function') return null;
  if (bytes.size > 128 * 1024 * 1024) {
    throw new Error(
      'This Echoo Desktop build is too old for long recording exports. Update Echoo Desktop and try again; the protected local master is still safe.'
    );
  }
  const result = await bridge.saveRecording({
    filename,
    format,
    mimeType,
    data: new Uint8Array(await bytes.arrayBuffer()),
    automatic,
    startedAt: startedAt || null,
  });
  if (result?.cancelled) return { saved: false, cancelled: true, format };
  if (!result?.saved) throw new Error(result?.error || 'Desktop recording save failed.');
  return {
    saved: true,
    filename,
    format,
    path: result.path || '',
    destination: ECHOO_RECORDINGS_LIBRARY,
  };
};

// Automatic device saving is independent of server replay readiness.
// MP3 is encoded locally from the OPFS WAV after the live stream is already
// off-air. WAV is copied directly. The server MP3 continues in parallel.
export const saveAutomaticLocalCopy = async ({
  blob,
  title,
  audioId,
  format = 'mp3',
  channelName = '',
  startedAt = null,
  onProgress = null,
  reservation = null,
} = {}) => {
  if (format === 'none') return { saved: false, skipped: 'device-copy-disabled' };

  const choice = format === 'wav' ? 'wav' : 'mp3';

  const reserved = reservation
    ? await Promise.resolve(reservation).catch(() => null)
    : null;

  if (!isDesktopBridge() && reserved?.mode === 'file-picker' && reserved.handle) {
    const writable = await reserved.handle.createWritable();
    try {
      if (choice === 'wav') {
        if (!isWavMaster(blob)) {
          throw new Error('The WAV master is not available for this device copy.');
        }
        await writable.write(blob);
      } else {
        const encoded = await createLocalMp3(blob, {
          onProgress,
          onChunk: (chunk) => writable.write(chunk),
        });
        if (!encoded?.encodedBytes) {
          throw new Error('Local MP3 encoding produced no audio.');
        }
      }
      await writable.close();
      return {
        saved: true,
        filename: reserved.filename,
        format: choice,
        source: choice === 'wav' ? 'local-master' : 'local-wav-encode',
        destination: 'preauthorized-file-picker',
      };
    } catch (error) {
      try { await writable.abort?.(); } catch { /* best effort */ }
      throw error;
    }
  }

  if (!isDesktopBridge()) {
    const filename = buildRecordingFilename({
      title,
      channelName,
      startedAt,
      format: choice,
    });

    if (choice === 'mp3' && audioId) {
      return startServerRecordingBrowserDownload({ audioId, filename });
    }

    let bytes = blob;
    let encodedLocal = null;
    if (choice === 'wav') {
      if (!isWavMaster(blob)) {
        throw new Error('The WAV master is not available for this device copy.');
      }
    } else if (isWavMaster(blob)) {
      encodedLocal = await createLocalMp3(blob, { onProgress });
      bytes = encodedLocal.blob;
    } else {
      throw new Error('A local WAV master is required for this MP3 device copy.');
    }

    if (!bytes?.size) {
      throw new Error('The completed device-copy file is empty.');
    }

    await downloadViaAnchor(bytes, filename);
    scheduleEncodedCleanup(encodedLocal);
    return {
      saved: false,
      downloadStarted: true,
      unverifiedDownload: true,
      filename,
      format: choice,
      source: choice === 'wav' ? 'local-master' : 'local-wav-encode',
      destination: 'browser-downloads',
      deviceKind: isLikelyPc() ? 'computer' : 'mobile',
    };
  }

  let bytes;
  let encodedLocal = null;
  let mimeType = choice === 'wav' ? 'audio/wav' : 'audio/mpeg';
  let source = 'local-master';

  if (choice === 'wav') {
    if (!isWavMaster(blob)) {
      return { saved: false, skipped: 'wav-master-unavailable', format: 'wav' };
    }
    bytes = blob;
  } else if (isWavMaster(blob)) {
    encodedLocal = await createLocalMp3(blob, { onProgress });
    bytes = encodedLocal.blob;
    source = 'local-wav-encode';
  } else if (audioId) {
    const filename = buildRecordingFilename({
      title,
      channelName,
      startedAt,
      format: 'mp3',
    });
    const streamed = await saveServerRecordingToDesktop({
      audioId,
      filename,
      automatic: true,
      startedAt,
    });
    if (streamed) return streamed;
    return { saved: false, skipped: 'local-mp3-source-unavailable', format: 'mp3' };
  } else {
    return { saved: false, skipped: 'local-mp3-source-unavailable', format: 'mp3' };
  }

  if (!bytes?.size) return { saved: false, skipped: 'device-bytes-unavailable', format: choice };

  const filename = buildRecordingFilename({
    title,
    channelName,
    startedAt,
    format: choice,
  });

  const desktopResult = await saveDesktopBytes({
    bytes,
    filename,
    format: choice,
    mimeType,
    automatic: true,
    startedAt,
  });
  if (desktopResult) {
    scheduleEncodedCleanup(encodedLocal, 0);
    return { ...desktopResult, source };
  }

  // Defensive fallback: desktop bridge disappeared after capability check.
  // Do not claim the file was saved; keep the local master for an explicit
  // user-triggered export.
  scheduleEncodedCleanup(encodedLocal, 0);
  return {
    saved: false,
    skipped: 'browser-user-gesture-required',
    requiresUserGesture: true,
    filename,
    format: choice,
    source,
  };
};

const saveLocalMp3WithPicker = async ({
  blob,
  filename,
  onProgress = null,
}) => {
  if (!isWavMaster(blob) || typeof window.showSaveFilePicker !== 'function') return null;

  let handle;
  try {
    // Open the picker before encoder initialization so this stays within the
    // user's save-button gesture.
    handle = await window.showSaveFilePicker({
      suggestedName: filename,
      startIn: 'desktop',
      types: [
        {
          description: 'MP3 audio',
          accept: { 'audio/mpeg': ['.mp3'] },
        },
      ],
    });
  } catch (error) {
    if (error?.name === 'AbortError') return { saved: false, cancelled: true, filename };
    return null;
  }

  const writable = await handle.createWritable();
  try {
    const encoded = await createLocalMp3(blob, {
      onProgress,
      onChunk: (chunk) => writable.write(chunk),
    });
    await writable.close();
    return {
      saved: true,
      filename,
      format: 'mp3',
      source: 'local-wav-encode',
      encodedBytes: encoded.encodedBytes,
      destination: 'file-picker',
    };
  } catch (error) {
    try { await writable.abort?.(); } catch { /* best effort */ }
    throw error;
  }
};

export const saveRecordingToPc = async ({
  blob,
  title,
  format,
  audioId,
  channelName = '',
  startedAt = null,
  onProgress = null,
  preparedMp3Blob = null,
  preparedMp3Dispose = null,
}) => {
  if (!blob?.size && !audioId) throw new Error('Nothing to save yet.');
  const choice = format === 'wav' ? 'wav' : format === 'opus' ? 'opus' : 'mp3';
  const base = cleanRecordingBase(title);
  const localMime = sourceMime(blob);

  let extension =
    choice === 'wav'
      ? 'wav'
      : choice === 'opus'
        ? localMime.includes('webm')
          ? 'webm'
          : localMime.includes('ogg')
            ? 'ogg'
            : 'opus'
        : 'mp3';
  let mime =
    choice === 'wav'
      ? 'audio/wav'
      : choice === 'opus'
        ? localMime.includes('webm')
          ? 'audio/webm'
          : 'audio/ogg'
        : 'audio/mpeg';

  const filename = buildRecordingFilename({
    title: title || base,
    channelName,
    startedAt,
    format: extension === 'wav'
      ? 'wav'
      : extension === 'opus' || extension === 'ogg' || extension === 'webm'
        ? 'opus'
        : 'mp3',
  }).replace(/\.opus$/i, `.${extension}`);

  // On phones, native file sharing must be invoked while the Save button still
  // owns a transient user gesture. WAV/Opus bytes are already ready, and a
  // previously prepared MP3 can also be shared immediately with no encode wait.
  if (!isDesktopBridge() && !isLikelyPc()) {
    const immediateBytes =
      choice === 'mp3'
        ? preparedMp3Blob
        : blob;
    if (immediateBytes?.size) {
      const mobileResult = await tryMobileShare({
        blob: immediateBytes,
        filename,
        mimeType: mime,
      });
      if (mobileResult) {
        if (mobileResult.saved && typeof preparedMp3Dispose === 'function') {
          window.setTimeout(() => {
            try {
              void Promise.resolve(preparedMp3Dispose()).catch(() => {});
            } catch {
              // Best-effort temporary MP3 cleanup.
            }
          }, 60_000);
        }
        return {
          ...mobileResult,
          format: choice,
          source: choice === 'mp3' ? 'prepared-local-mp3' : 'local-master',
        };
      }
    }
  }

  // User-requested MP3 can be written incrementally on supporting desktop
  // browsers, so a long WAV never needs to become one giant in-memory MP3.
  if (choice === 'mp3' && !isDesktopBridge() && !preparedMp3Blob?.size) {
    const streamed = await saveLocalMp3WithPicker({
      blob,
      filename,
      onProgress,
    });
    if (streamed) return streamed;
  }

  let bytes = choice === 'mp3' && preparedMp3Blob?.size ? preparedMp3Blob : blob;
  let encodedLocal = null;
  let source = choice === 'mp3' && preparedMp3Blob?.size
    ? 'prepared-local-mp3'
    : 'local-master';

  if (choice === 'mp3') {
    if (preparedMp3Blob?.size) {
      // Ready from a previous phone tap. Do not encode the WAV again.
    } else if (isWavMaster(blob)) {
      encodedLocal = await createLocalMp3(blob, { onProgress });
      bytes = encodedLocal.blob;
      source = 'local-wav-encode';
    } else if (audioId) {
      if (isDesktopBridge()) {
        const streamed = await saveServerRecordingToDesktop({
          audioId,
          filename,
          automatic: false,
          startedAt,
        });
        if (streamed) return streamed;
      }
      return startServerRecordingBrowserDownload({ audioId, filename });
    } else {
      throw new Error('A local WAV master is required to create an MP3 while the server is unavailable.');
    }
  } else if (choice === 'wav') {
    if (!isWavMaster(bytes)) {
      throw new Error('The WAV master is no longer available on this device.');
    }
  } else {
    if (!bytes?.size || !(localMime.includes('opus') || localMime.includes('ogg') || localMime.includes('webm'))) {
      throw new Error('The compressed Opus master is no longer available on this device.');
    }
  }

  if (!bytes?.size) throw new Error('Recording bytes are not available.');

  const desktopResult = await saveDesktopBytes({
    bytes,
    filename,
    format: choice,
    mimeType: mime,
    automatic: false,
    startedAt,
  });
  if (desktopResult) {
    scheduleEncodedCleanup(encodedLocal, 0);
    return { ...desktopResult, source };
  }

  if (!isLikelyPc() && choice === 'mp3' && encodedLocal) {
    const mobileResult = await tryMobileShare({
      blob: bytes,
      filename,
      mimeType: mime,
    });
    if (mobileResult) {
      // Keep the temporary OPFS MP3 alive briefly after the native share sheet
      // resolves; some mobile targets finish reading the File asynchronously.
      if (mobileResult.saved) scheduleEncodedCleanup(encodedLocal);
      return { ...mobileResult, format: choice, source };
    }

    // Encoding itself succeeded, but the original tap no longer owns a native
    // share gesture. Preserve this prepared MP3 in OPFS/memory and ask for one
    // more explicit tap. That second tap opens the share sheet immediately and
    // does not re-encode the long WAV.
    return {
      saved: false,
      prepared: true,
      requiresSecondTap: true,
      preparedBlob: bytes,
      preparedDispose: encodedLocal.dispose || null,
      filename,
      format: 'mp3',
      source,
      destination: 'prepared-local-mp3',
    };
  }

  // Chromium desktop for WAV/Opus/server-MP3. Local WAV→MP3 already used the
  // streaming picker above, so this branch does not buffer that conversion.
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        startIn: 'desktop',
        types: [
          {
            description: choice === 'wav' ? 'WAV audio' : choice === 'opus' ? 'Opus audio' : 'MP3 audio',
            accept: { [mime]: [`.${extension}`] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      scheduleEncodedCleanup(encodedLocal, 0);
      return { saved: true, filename, format: choice, source, destination: 'file-picker' };
    } catch (error) {
      if (error?.name === 'AbortError') return { saved: false, cancelled: true, filename };
      // Fall through to a normal download.
    }
  }

  await downloadViaAnchor(bytes, filename);
  scheduleEncodedCleanup(encodedLocal);
  return {
    saved: false,
    downloadStarted: true,
    unverifiedDownload: true,
    filename,
    format: choice,
    source,
    destination: 'browser-downloads',
    deviceKind: isLikelyPc() ? 'computer' : 'mobile',
  };
};

export default {
  ECHOO_RECORDINGS_LIBRARY,
  RECORDING_PC_FORMATS,
  cleanRecordingBase,
  buildRecordingFilename,
  formatRecordingDateStamp,
  isLikelyPc,
  downloadViaAnchor,
  saveAutomaticLocalCopy,
  saveRecordingToPc,
  fetchServerRecordingBlob,
  prepareServerRecordingDownload,
  waitForServerMp3,
  prepareAutomaticLocalCopyDestination,
};
