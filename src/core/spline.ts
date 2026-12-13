import * as THREE from 'three';
import type { SurfaceType, TrackControlPoint, TrackDefinition } from '../types';

export interface TrackFrame {
  s: number;
  t: number;
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  up: THREE.Vector3;
  right: THREE.Vector3;
  bank: number;
  width: number;
  curvature: number; // signed horizontal curvature (1/m): >0 turning left, <0 turning right
}

export interface TrackProjection {
  s: number;
  t: number;
  sampleIndex: number;
  lateral: number; // signed distance from center along frame.right (+ right, - left)
  roadHeight: number;
  frame: TrackFrame;
  surface: SurfaceType;
  halfWidth: number;
  barrierLimit: number;
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Uniform arc-length closed 3D spline for a racing circuit.
 * Shared across track mesh generation, physics surface queries, AI lookahead, and minimap.
 */
export class TrackSpline {
  readonly samples: TrackFrame[] = [];
  readonly totalLength: number;
  readonly sampleCount: number;
  readonly sampleStep: number;
  readonly bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  readonly definition: TrackDefinition;

  private readonly gridCellSize = 24;
  private readonly spatialGrid = new Map<string, number[]>();

  constructor(definition: TrackDefinition, sampleCount = 720) {
    this.definition = definition;
    this.sampleCount = sampleCount;

    const pts = definition.controlPoints;
    const n = pts.length;
    const rawVecs = pts.map((p) => new THREE.Vector3(p.x, p.y, p.z));
    const curve = new THREE.CatmullRomCurve3(rawVecs, true, 'centripetal', 0.5);

    // Measure high-res arc length table
    const denseCount = sampleCount * 4;
    const densePositions: THREE.Vector3[] = [];
    const denseLengths: number[] = [0];
    let accLen = 0;

    for (let i = 0; i <= denseCount; i++) {
      const u = (i % denseCount) / denseCount;
      const p = curve.getPoint(u);
      densePositions.push(p);
      if (i > 0) {
        accLen += p.distanceTo(densePositions[i - 1]);
        denseLengths.push(accLen);
      }
    }
    this.totalLength = accLen;
    this.sampleStep = this.totalLength / sampleCount;

    // Interpolate control-point scalar attributes (bank & width) by curve u
    const sampleScalar = (u: number, getter: (cp: TrackControlPoint) => number): number => {
      const scaled = ((u % 1) + 1) % 1 * n;
      const i0 = Math.floor(scaled) % n;
      const i1 = (i0 + 1) % n;
      const iPrev = (i0 - 1 + n) % n;
      const i2 = (i0 + 2) % n;
      const f = scaled - Math.floor(scaled);
      // Smooth Catmull-Rom scalar interpolation
      const p0 = getter(pts[iPrev]);
      const p1 = getter(pts[i0]);
      const p2 = getter(pts[i1]);
      const p3 = getter(pts[i2]);
      const f2 = f * f;
      const f3 = f2 * f;
      return 0.5 * (
        (2 * p1) +
        (-p0 + p2) * f +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * f2 +
        (-p0 + 3 * p1 - 3 * p2 + p3) * f3
      );
    };

    // Resample uniformly by arc length
    let denseIdx = 0;
    const uniformPos: THREE.Vector3[] = [];
    const uniformBank: number[] = [];
    const uniformWidth: number[] = [];

    for (let i = 0; i < sampleCount; i++) {
      const targetS = i * this.sampleStep;
      while (denseIdx < denseCount - 1 && denseLengths[denseIdx + 1] < targetS) {
        denseIdx++;
      }
      const l0 = denseLengths[denseIdx];
      const l1 = denseLengths[denseIdx + 1];
      const frac = l1 > l0 ? (targetS - l0) / (l1 - l0) : 0;
      const u = (denseIdx + frac) / denseCount;

      const pos = new THREE.Vector3().lerpVectors(
        densePositions[denseIdx],
        densePositions[denseIdx + 1],
        frac
      );
      uniformPos.push(pos);
      uniformBank.push(sampleScalar(u, (cp) => cp.bank ?? 0));
      uniformWidth.push(sampleScalar(u, (cp) => cp.width ?? definition.defaultWidth));
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    // Build orthonormal road frames + horizontal curvature
    for (let i = 0; i < sampleCount; i++) {
      const prev = uniformPos[(i - 1 + sampleCount) % sampleCount];
      const curr = uniformPos[i];
      const next = uniformPos[(i + 1) % sampleCount];
      const prev2 = uniformPos[(i - 3 + sampleCount) % sampleCount];
      const next2 = uniformPos[(i + 3) % sampleCount];

      const tangent = new THREE.Vector3().subVectors(next, prev).normalize();

      // Horizontal curvature estimation using wider window for smooth AI lookahead
      const tBefore = new THREE.Vector3().subVectors(curr, prev2);
      tBefore.y = 0;
      tBefore.normalize();
      const tAfter = new THREE.Vector3().subVectors(next2, curr);
      tAfter.y = 0;
      tAfter.normalize();

      // Cross Y of (tBefore x tAfter): >0 when turning left (CCW from above in Y-up)
      const crossY = tBefore.z * tAfter.x - tBefore.x * tAfter.z;
      const dot = THREE.MathUtils.clamp(tBefore.dot(tAfter), -1, 1);
      const angle = Math.atan2(crossY, dot);
      const curvature = angle / (this.sampleStep * 6);

      // Compute flat right vector = tangent x WORLD_UP
      // Check: if tangent=(0,0,1), tangent x (0,1,0) = (-1,0,0) = RIGHT!
      const flatRight = new THREE.Vector3().crossVectors(tangent, WORLD_UP).normalize();
      const flatUp = new THREE.Vector3().crossVectors(flatRight, tangent).normalize();

      // Apply road banking: positive bank rotates road so RIGHT edge is higher (+Y) for a left turn
      // right_banked = flatRight * cos(bank) + flatUp * sin(bank)
      // up_banked    = flatUp * cos(bank) - flatRight * sin(bank)
      const bank = uniformBank[i];
      const cosB = Math.cos(bank);
      const sinB = Math.sin(bank);
      const right = new THREE.Vector3()
        .addScaledVector(flatRight, cosB)
        .addScaledVector(flatUp, sinB)
        .normalize();
      const up = new THREE.Vector3()
        .addScaledVector(flatUp, cosB)
        .addScaledVector(flatRight, -sinB)
        .normalize();

      const s = i * this.sampleStep;
      const t = i / sampleCount;

      this.samples.push({
        s,
        t,
        position: curr,
        tangent,
        up,
        right,
        bank,
        width: uniformWidth[i],
        curvature,
      });

      if (curr.x < minX) minX = curr.x;
      if (curr.x > maxX) maxX = curr.x;
      if (curr.z < minZ) minZ = curr.z;
      if (curr.z > maxZ) maxZ = curr.z;

      // Insert into spatial grid (covering nearby cells for fast lookup)
      const gx = Math.floor(curr.x / this.gridCellSize);
      const gz = Math.floor(curr.z / this.gridCellSize);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oz = -1; oz <= 1; oz++) {
          const key = `${gx + ox},${gz + oz}`;
          let bucket = this.spatialGrid.get(key);
          if (!bucket) {
            bucket = [];
            this.spatialGrid.set(key, bucket);
          }
          bucket.push(i);
        }
      }
    }

    this.bounds = { minX, maxX, minZ, maxZ };
  }

  wrapS(s: number): number {
    const len = this.totalLength;
    return ((s % len) + len) % len;
  }

  /**
   * Returns an interpolated TrackFrame at arc-length distance s (wraps smoothly).
   */
  getFrameAtS(s: number, target?: TrackFrame): TrackFrame {
    const ws = this.wrapS(s);
    const exactIdx = ws / this.sampleStep;
    const i0 = Math.floor(exactIdx) % this.sampleCount;
    const i1 = (i0 + 1) % this.sampleCount;
    const f = exactIdx - Math.floor(exactIdx);

    const a = this.samples[i0];
    const b = this.samples[i1];

    const out: TrackFrame = target ?? {
      s: ws,
      t: ws / this.totalLength,
      position: new THREE.Vector3(),
      tangent: new THREE.Vector3(),
      up: new THREE.Vector3(),
      right: new THREE.Vector3(),
      bank: 0,
      width: 0,
      curvature: 0,
    };

    out.s = ws;
    out.t = ws / this.totalLength;
    out.position.lerpVectors(a.position, b.position, f);
    out.tangent.lerpVectors(a.tangent, b.tangent, f).normalize();
    out.up.lerpVectors(a.up, b.up, f).normalize();
    out.right.lerpVectors(a.right, b.right, f).normalize();
    out.bank = THREE.MathUtils.lerp(a.bank, b.bank, f);
    out.width = THREE.MathUtils.lerp(a.width, b.width, f);
    out.curvature = THREE.MathUtils.lerp(a.curvature, b.curvature, f);
    return out;
  }

  getFrameAtT(t: number, target?: TrackFrame): TrackFrame {
    return this.getFrameAtS(t * this.totalLength, target);
  }

  /**
   * Projects world (x, z) onto the nearest point on the track spline.
   * Passing hintS uses a fast local window search first to prevent bridge/hairpin jumping.
   */
  projectPoint(x: number, z: number, hintS?: number): TrackProjection {
    let bestIdx = 0;
    let bestDistSq = Infinity;

    if (hintS !== undefined && Number.isFinite(hintS)) {
      const centerIdx = Math.floor(this.wrapS(hintS) / this.sampleStep) % this.sampleCount;
      const windowRadius = 24; // ~50-65m window around previous s
      for (let d = -windowRadius; d <= windowRadius; d++) {
        const idx = (centerIdx + d + this.sampleCount) % this.sampleCount;
        const p = this.samples[idx].position;
        const dx = x - p.x;
        const dz = z - p.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestIdx = idx;
        }
      }
    }

    // Fallback to spatial grid / full scan if no hint or far from hint
    if (bestDistSq > 900) {
      const gx = Math.floor(x / this.gridCellSize);
      const gz = Math.floor(z / this.gridCellSize);
      const bucket = this.spatialGrid.get(`${gx},${gz}`);
      if (bucket && bucket.length > 0) {
        bestDistSq = Infinity;
        for (let k = 0; k < bucket.length; k++) {
          const idx = bucket[k];
          const p = this.samples[idx].position;
          const dx = x - p.x;
          const dz = z - p.z;
          const dSq = dx * dx + dz * dz;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestIdx = idx;
          }
        }
      } else {
        bestDistSq = Infinity;
        for (let i = 0; i < this.sampleCount; i++) {
          const p = this.samples[i].position;
          const dx = x - p.x;
          const dz = z - p.z;
          const dSq = dx * dx + dz * dz;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestIdx = i;
          }
        }
      }
    }

    // Refine along tangent to continuous arc-length s
    const base = this.samples[bestIdx];
    const relX = x - base.position.x;
    const relZ = z - base.position.z;
    const along = relX * base.tangent.x + relZ * base.tangent.z;
    const refinedS = this.wrapS(base.s + along);
    const frame = this.getFrameAtS(refinedS);

    // Lateral distance along horizontal projection of frame.right
    const rx = x - frame.position.x;
    const rz = z - frame.position.z;
    const rightHorizLen = Math.hypot(frame.right.x, frame.right.z) || 1;
    const lateral = (rx * frame.right.x + rz * frame.right.z) / rightHorizLen;

    const halfWidth = frame.width * 0.5;
    const absLat = Math.abs(lateral);
    const curbOuter = halfWidth + this.definition.curbWidth;
    const barrierLimit = halfWidth + this.definition.curbWidth + this.definition.shoulderWidth;

    let surface: SurfaceType = 'asphalt';
    if (absLat > curbOuter) {
      surface = 'shoulder';
    } else if (absLat > halfWidth - 0.15) {
      surface = 'curb';
    }

    // Exact banked surface height at lateral offset
    const clampedLatForHeight = THREE.MathUtils.clamp(lateral, -barrierLimit, barrierLimit);
    const roadHeight = frame.position.y + frame.right.y * clampedLatForHeight;

    return {
      s: refinedS,
      t: refinedS / this.totalLength,
      sampleIndex: bestIdx,
      lateral,
      roadHeight,
      frame,
      surface,
      halfWidth,
      barrierLimit,
    };
  }
}
