import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { measureAudioSamples, METER_FLOOR_DBFS } from './audioMetering.js';

test('sample peak and RMS readings use dBFS amplitude conversion', () => {
  const measured = measureAudioSamples(Float32Array.of(0.5, -0.5));

  assert.ok(Math.abs(measured.peakDb - (20 * Math.log10(0.5))) < 1e-10);
  assert.ok(Math.abs(measured.rmsDb - (20 * Math.log10(0.5))) < 1e-10);
  assert.ok(Math.abs(measured.level - ((measured.peakDb - METER_FLOOR_DBFS) / 60)) < 1e-10);
});

test('silence stays at the calibrated meter floor and full scale reads 0 dBFS', () => {
  const silence = measureAudioSamples(new Float32Array(16));
  const fullScale = measureAudioSamples(Float32Array.of(1));
  const overSample = Float32Array.of(1.2)[0];
  const overFullScale = measureAudioSamples(Float32Array.of(overSample));

  assert.deepEqual(silence, { level: 0, rmsDb: METER_FLOOR_DBFS, peakDb: METER_FLOOR_DBFS });
  assert.equal(fullScale.peakDb, 0);
  assert.equal(fullScale.level, 1);
  assert.ok(Math.abs(overFullScale.peakDb - (20 * Math.log10(overSample))) < 1e-10);
  assert.equal(overFullScale.level, 1);
});

test('Host fader keeps its meter pre-fader and writes the program gain node', async () => {
  const source = await readFile(new URL('./echooMixerService.js', import.meta.url), 'utf8');
  assert.match(source, /source\.connect\(analyser\);\s*analyser\.connect\(gainNode\);/);
  assert.match(source, /analyser\.connect\(channelSplitter\);\s*channelSplitter\.connect\(leftAnalyser, 0\);\s*channelSplitter\.connect\(rightAnalyser, 1\);/);
  assert.match(source, /const right = sourceState\?\.isMono \? left : measuredRight;/);
  assert.match(source, /node\.gain\.value\s*=\s*channel\.muted\s*\?\s*0\s*:\s*channel\.gain/);
  assert.match(source, /export const setMixerChannelGainDb[\s\S]*?setMixerChannelGain\(channelId, dbToGain\(safeDb\)\);/);
});

test('microphone failures provide actionable recovery guidance', async () => {
  const source = await readFile(new URL('./echooMixerService.js', import.meta.url), 'utf8');
  assert.match(source, /export const describeMicrophoneAccessError/);
  assert.match(source, /Windows Settings > Privacy & security > Microphone/);
  assert.match(source, /Windows reports microphone access is allowed, but Echoo/);
  assert.match(source, /No microphone was found/);
  assert.match(source, /This microphone is busy or unavailable/);
  assert.match(source, /await requestMicrophone\(constraints\)/);
});
