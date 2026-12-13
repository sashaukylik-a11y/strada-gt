import type { CarId, GameSettings, GhostSample, TrackId, TrackRecord } from '../types';

const SETTINGS_KEY = 'strada_gt_settings_v1';
const RECORDS_KEY = 'strada_gt_records_v1';

export const DEFAULT_SETTINGS: GameSettings = {
  quality: 'high',
  showFps: true,
  volume: 0.72,
  muted: false,
  touchControls: 'auto',
};

export function loadSettings(): GameSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<GameSettings>;
    return {
      quality:
        parsed.quality === 'low' || parsed.quality === 'medium' || parsed.quality === 'high'
          ? parsed.quality
          : DEFAULT_SETTINGS.quality,
      showFps: typeof parsed.showFps === 'boolean' ? parsed.showFps : DEFAULT_SETTINGS.showFps,
      volume: typeof parsed.volume === 'number' ? Math.max(0, Math.min(1, parsed.volume)) : DEFAULT_SETTINGS.volume,
      muted: typeof parsed.muted === 'boolean' ? parsed.muted : DEFAULT_SETTINGS.muted,
      touchControls:
        parsed.touchControls === 'auto' || parsed.touchControls === 'on' || parsed.touchControls === 'off'
          ? parsed.touchControls
          : DEFAULT_SETTINGS.touchControls,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: GameSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore quota or storage restriction errors
  }
}

type RecordsMap = Partial<Record<TrackId, TrackRecord>>;

function loadAllRecords(): RecordsMap {
  try {
    const raw = localStorage.getItem(RECORDS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as RecordsMap;
  } catch {
    return {};
  }
}

function saveAllRecords(records: RecordsMap): void {
  try {
    localStorage.setItem(RECORDS_KEY, JSON.stringify(records));
  } catch {
    // If ghost samples exceed quota, retry saving records without ghost samples
    try {
      const stripped: RecordsMap = {};
      for (const [k, v] of Object.entries(records) as [TrackId, TrackRecord][]) {
        if (!v) continue;
        stripped[k] = {
          bestLapSec: v.bestLapSec,
          bestLapCarId: v.bestLapCarId,
          bestRaceSec: v.bestRaceSec,
          bestRaceCarId: v.bestRaceCarId,
        };
      }
      localStorage.setItem(RECORDS_KEY, JSON.stringify(stripped));
    } catch {
      // Ignore storage error
    }
  }
}

export function getTrackRecord(trackId: TrackId): TrackRecord | null {
  const all = loadAllRecords();
  return all[trackId] ?? null;
}

export function getAllTrackRecords(): RecordsMap {
  return loadAllRecords();
}

/**
 * Downsamples and rounds ghost samples to keep localStorage fast and compact (~300 samples/lap).
 */
function compactGhostSamples(samples: GhostSample[]): GhostSample[] {
  if (samples.length <= 2) return samples;
  const maxSamples = 320;
  const step = Math.max(1, Math.floor(samples.length / maxSamples));
  const out: GhostSample[] = [];
  for (let i = 0; i < samples.length; i += step) {
    const s = samples[i];
    out.push({
      t: Math.round(s.t * 1000) / 1000,
      x: Math.round(s.x * 100) / 100,
      y: Math.round(s.y * 100) / 100,
      z: Math.round(s.z * 100) / 100,
      yaw: Math.round(s.yaw * 1000) / 1000,
      pitch: Math.round(s.pitch * 1000) / 1000,
      roll: Math.round(s.roll * 1000) / 1000,
      splineT: Math.round(s.splineT * 10000) / 10000,
    });
  }
  const last = samples[samples.length - 1];
  if (out[out.length - 1].t < last.t) {
    out.push({
      t: Math.round(last.t * 1000) / 1000,
      x: Math.round(last.x * 100) / 100,
      y: Math.round(last.y * 100) / 100,
      z: Math.round(last.z * 100) / 100,
      yaw: Math.round(last.yaw * 1000) / 1000,
      pitch: Math.round(last.pitch * 1000) / 1000,
      roll: Math.round(last.roll * 1000) / 1000,
      splineT: Math.round(last.splineT * 10000) / 10000,
    });
  }
  return out;
}

export interface RecordSaveResult {
  isNewBestLap: boolean;
  previousBestLapSec: number | null;
  isNewBestRace: boolean;
  previousBestRaceSec: number | null;
}

export function saveLapRecord(
  trackId: TrackId,
  lapTimeSec: number,
  carId: CarId,
  ghostSamples?: GhostSample[]
): RecordSaveResult {
  const all = loadAllRecords();
  const existing = all[trackId];
  const prevBest = existing?.bestLapSec ?? null;
  const isNewBestLap = prevBest === null || lapTimeSec < prevBest;

  if (isNewBestLap) {
    all[trackId] = {
      ...existing,
      bestLapSec: lapTimeSec,
      bestLapCarId: carId,
      ghostSamples: ghostSamples ? compactGhostSamples(ghostSamples) : existing?.ghostSamples,
    };
    saveAllRecords(all);
  }

  return {
    isNewBestLap,
    previousBestLapSec: prevBest,
    isNewBestRace: false,
    previousBestRaceSec: existing?.bestRaceSec ?? null,
  };
}

export function saveRaceRecord(trackId: TrackId, raceTimeSec: number, carId: CarId): {
  isNewBestRace: boolean;
  previousBestRaceSec: number | null;
} {
  const all = loadAllRecords();
  const existing = all[trackId];
  const prevBest = existing?.bestRaceSec ?? null;
  const isNewBestRace = prevBest === null || raceTimeSec < prevBest;

  if (isNewBestRace && existing) {
    all[trackId] = {
      ...existing,
      bestRaceSec: raceTimeSec,
      bestRaceCarId: carId,
    };
    saveAllRecords(all);
  } else if (isNewBestRace) {
    all[trackId] = {
      bestLapSec: raceTimeSec,
      bestLapCarId: carId,
      bestRaceSec: raceTimeSec,
      bestRaceCarId: carId,
    };
    saveAllRecords(all);
  }

  return { isNewBestRace, previousBestRaceSec: prevBest };
}
