export const METER_FLOOR_DBFS = -60;

const amplitudeToDb = (amplitude) =>
  amplitude > 0 ? 20 * Math.log10(amplitude) : Number.NEGATIVE_INFINITY;

export const measureAudioSamples = (samples) => {
  if (!samples?.length) {
    return { level: 0, rmsDb: METER_FLOOR_DBFS, peakDb: METER_FLOOR_DBFS };
  }

  let sum = 0;
  let peak = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.abs(samples[index]);
    sum += sample * sample;
    if (sample > peak) peak = sample;
  }

  const rms = Math.sqrt(sum / samples.length);
  const rmsDb = Math.max(METER_FLOOR_DBFS, amplitudeToDb(rms));
  const peakDb = Math.max(METER_FLOOR_DBFS, amplitudeToDb(peak));
  const level = Math.max(
    0,
    Math.min(1, (peakDb - METER_FLOOR_DBFS) / Math.abs(METER_FLOOR_DBFS))
  );

  return { level, rmsDb, peakDb };
};
