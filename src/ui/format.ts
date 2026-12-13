export function formatTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '--:--.---';
  }
  const totalMs = Math.round(seconds * 1000);
  const mins = Math.floor(totalMs / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${mins}:${secs.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
}

export function formatDelta(deltaSec: number): string {
  const sign = deltaSec <= 0 ? '-' : '+';
  const abs = Math.abs(deltaSec);
  return `${sign}${abs.toFixed(2)} с`;
}

export function formatDistanceKm(meters: number): string {
  return `${(meters / 1000).toFixed(2)} км`;
}
