import type { TrackSpline } from '../core/spline';
import type { CarPhysicsState } from '../types';

export interface GhostMarker {
  x: number;
  z: number;
  yaw: number;
  visible: boolean;
}

/**
 * Crisp 2D canvas minimap showing the exact spline silhouette, start line,
 * opponents/ghost, and directional player arrow.
 */
export class MinimapRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private spline: TrackSpline | null = null;
  private scale = 1;
  private offsetX = 0;
  private offsetZ = 0;
  private pad = 16;
  private cachedPath: Array<{ x: number; y: number }> = [];
  private startP1 = { x: 0, y: 0 };
  private startP2 = { x: 0, y: 0 };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D context for minimap');
    }
    this.ctx = ctx;
  }

  setTrack(spline: TrackSpline): void {
    this.spline = spline;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = 152;
    this.canvas.width = size * dpr;
    this.canvas.height = size * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const { minX, maxX, minZ, maxZ } = spline.bounds;
    const spanX = Math.max(1, maxX - minX);
    const spanZ = Math.max(1, maxZ - minZ);
    const usable = size - this.pad * 2;
    this.scale = Math.min(usable / spanX, usable / spanZ);

    const drawW = spanX * this.scale;
    const drawH = spanZ * this.scale;
    this.offsetX = (size - drawW) * 0.5 - minX * this.scale;
    this.offsetZ = (size - drawH) * 0.5 - minZ * this.scale;

    this.cachedPath = [];
    const stride = Math.max(1, Math.floor(spline.sampleCount / 180));
    for (let i = 0; i < spline.sampleCount; i += stride) {
      const p = spline.samples[i].position;
      this.cachedPath.push({
        x: this.worldToMapX(p.x),
        y: this.worldToMapY(p.z),
      });
    }

    const f0 = spline.samples[0];
    const halfBar = 7;
    this.startP1 = {
      x: this.worldToMapX(f0.position.x) - f0.right.x * halfBar,
      y: this.worldToMapY(f0.position.z) - f0.right.z * halfBar,
    };
    this.startP2 = {
      x: this.worldToMapX(f0.position.x) + f0.right.x * halfBar,
      y: this.worldToMapY(f0.position.z) + f0.right.z * halfBar,
    };
  }

  private worldToMapX(wx: number): number {
    return wx * this.scale + this.offsetX;
  }

  private worldToMapY(wz: number): number {
    return wz * this.scale + this.offsetZ;
  }

  render(cars: CarPhysicsState[], ghost?: GhostMarker | null): void {
    if (!this.spline || this.cachedPath.length === 0) return;

    const ctx = this.ctx;
    const size = 152;
    ctx.clearRect(0, 0, size, size);

    // Track outer stroke (dark casing)
    ctx.beginPath();
    ctx.moveTo(this.cachedPath[0].x, this.cachedPath[0].y);
    for (let i = 1; i < this.cachedPath.length; i++) {
      ctx.lineTo(this.cachedPath[i].x, this.cachedPath[i].y);
    }
    ctx.closePath();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(8, 10, 14, 0.85)';
    ctx.lineWidth = 7.5;
    ctx.stroke();

    // Track inner ribbon
    ctx.strokeStyle = 'rgba(220, 228, 240, 0.52)';
    ctx.lineWidth = 3.5;
    ctx.stroke();

    // Start/finish line tick
    ctx.beginPath();
    ctx.moveTo(this.startP1.x, this.startP1.y);
    ctx.lineTo(this.startP2.x, this.startP2.y);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // Ghost marker in time trial
    if (ghost && ghost.visible) {
      const gx = this.worldToMapX(ghost.x);
      const gy = this.worldToMapY(ghost.z);
      ctx.beginPath();
      ctx.arc(gx, gy, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(72, 232, 255, 0.9)';
      ctx.fill();
    }

    // AI opponents
    let player: CarPhysicsState | null = null;
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i];
      if (car.isPlayer) {
        player = car;
        continue;
      }
      const cx = this.worldToMapX(car.x);
      const cy = this.worldToMapY(car.z);
      ctx.beginPath();
      ctx.arc(cx, cy, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = '#d4dae4';
      ctx.fill();
      ctx.strokeStyle = '#0a0d12';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Player directional triangle marker
    if (player) {
      const px = this.worldToMapX(player.x);
      const py = this.worldToMapY(player.z);
      // Forward vector in world XZ is (sin(yaw), cos(yaw))
      const angle = Math.atan2(Math.cos(player.yaw), Math.sin(player.yaw));
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(6.5, 0);
      ctx.lineTo(-4.5, -4.2);
      ctx.lineTo(-2.2, 0);
      ctx.lineTo(-4.5, 4.2);
      ctx.closePath();
      ctx.fillStyle = '#ff4b2b';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.restore();
    }
  }
}

/**
 * Generates a crisp inline SVG path preview of a TrackSpline for track selection cards in the garage.
 */
export function buildTrackSvgPath(spline: TrackSpline, width = 120, height = 74, pad = 10): string {
  const { minX, maxX, minZ, maxZ } = spline.bounds;
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanZ);
  const ox = (width - spanX * scale) * 0.5 - minX * scale;
  const oz = (height - spanZ * scale) * 0.5 - minZ * scale;

  const stride = Math.max(1, Math.floor(spline.sampleCount / 96));
  const cmds: string[] = [];
  for (let i = 0; i < spline.sampleCount; i += stride) {
    const p = spline.samples[i].position;
    const x = (p.x * scale + ox).toFixed(1);
    const y = (p.z * scale + oz).toFixed(1);
    cmds.push(`${i === 0 ? 'M' : 'L'}${x},${y}`);
  }
  cmds.push('Z');
  return cmds.join(' ');
}
