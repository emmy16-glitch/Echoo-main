import test from 'node:test';
import assert from 'node:assert/strict';
import { selectEmbeddedArtworkStream } from '../src/services/embeddedAudioArtwork.js';

test('embedded artwork selection accepts supported attached-picture streams only', () => {
  const streams = [
    { index: 0, codec_name: 'mjpeg', disposition: { attached_pic: 0 } },
    { index: 1, codec_name: 'h264', disposition: { attached_pic: 1 } },
    { index: 2, codec_name: 'png', disposition: { attached_pic: 1 } },
  ];

  assert.equal(selectEmbeddedArtworkStream(streams), streams[2]);
});

test('embedded artwork selection ignores unsupported or malformed streams', () => {
  assert.equal(selectEmbeddedArtworkStream([
    { index: 1, codec_name: 'bmp', disposition: { attached_pic: 1 } },
    { index: '1', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
    { codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
  ]), null);
  assert.equal(selectEmbeddedArtworkStream(null), null);
});
