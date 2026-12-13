import * as THREE from 'three';
import type {
  CarCameraAnchors,
  CarDimensions,
  CarId,
  CarRig,
  CarSpec,
} from '../types';

export interface BuildCarOptions {
  primaryColorOverride?: string;
  accentColorOverride?: string;
  isGhost?: boolean;
  enableHeadlightSpotlights?: boolean;
  castShadow?: boolean;
}

interface ResourceTracker {
  geometries: THREE.BufferGeometry[];
  materials: THREE.Material[];
  textures: THREE.Texture[];
}

type SplineKnot = [number, number]; // [z, value], sorted strictly descending by z

interface BodySculptSpec {
  plateText: string;
  noseSweep: number;
  tailSweep: number;
  frontArchR: number;
  rearArchR: number;
  archCY: number;
  // Longitudinal monotone splines (z from +halfL to -halfL)
  centerTopY: SplineKnot[];
  fenderCrestY: SplineKnot[];
  shoulderY: SplineKnot[];
  floorY: SplineKnot[];
  halfWTop: SplineKnot[];
  halfWShoulder: SplineKnot[];
  halfWMid: SplineKnot[];
  halfWLow: SplineKnot[];
  coveDepth: SplineKnot[];
  // Greenhouse teardrop dimensions
  cabinFrontZ: number;
  roofFrontZ: number;
  roofPeakZ: number;
  roofRearZ: number;
  glassRearZ: number;
  cabinBaseW: number;
  cabinTopW: number;
  roofCrown: number;
  doubleBubble: number;
  // Exterior fixture heights
  headlightY: number;
  taillightY: number;
  deckRearY: number;
  rearDiffuserY: number;
}

function trackGeo<T extends THREE.BufferGeometry>(tracker: ResourceTracker, geo: T): T {
  tracker.geometries.push(geo);
  return geo;
}

function trackMat<T extends THREE.Material>(tracker: ResourceTracker, mat: T): T {
  tracker.materials.push(mat);
  return mat;
}

function trackTex<T extends THREE.Texture>(tracker: ResourceTracker, tex: T): T {
  tracker.textures.push(tex);
  return tex;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Guarantees external shadow-toggle traversals (like RaceEngine.applyQuality or GarageScene.setQuality)
 * never turn transparent overlays (ground AO quad, brake halos, headlight cones, glass lenses) into shadow casters.
 */
function lockNoCastShadow(obj: THREE.Object3D): void {
  obj.castShadow = false;
  obj.userData.noShadowCast = true;
  Object.defineProperty(obj, 'castShadow', {
    get: () => false,
    set: () => {},
    configurable: true,
  });
}

/**
 * Fritsch-Carlson monotone cubic Hermite interpolation over knots sorted descending in Z (+halfL -> -halfL).
 * Produces silky C1 curves with zero overshoot or ringing between design stations.
 */
function evalMonotoneSpline(knots: SplineKnot[], z: number): number {
  const n = knots.length;
  if (n === 0) return 0;
  if (n === 1) return knots[0][1];
  if (z >= knots[0][0]) return knots[0][1];
  if (z <= knots[n - 1][0]) return knots[n - 1][1];

  // Reverse parameter u = -z so u is strictly increasing
  let seg = 0;
  for (let i = 0; i < n - 1; i++) {
    if (z <= knots[i][0] && z >= knots[i + 1][0]) {
      seg = i;
      break;
    }
  }

  const h = (i: number) => knots[i][0] - knots[i + 1][0]; // positive step
  const secant = (i: number) => (knots[i + 1][1] - knots[i][1]) / Math.max(1e-6, h(i));

  const slopeAt = (idx: number): number => {
    if (idx === 0) return secant(0);
    if (idx === n - 1) return secant(n - 2);
    const d0 = secant(idx - 1);
    const d1 = secant(idx);
    if (d0 * d1 <= 0) return 0;
    const w0 = 2 * h(idx) + h(idx - 1);
    const w1 = h(idx) + 2 * h(idx - 1);
    return (w0 + w1) / (w0 / d0 + w1 / d1);
  };

  const step = Math.max(1e-6, h(seg));
  const t = clamp((knots[seg][0] - z) / step, 0, 1);
  const y0 = knots[seg][1];
  const y1 = knots[seg + 1][1];
  const m0 = slopeAt(seg) * step;
  const m1 = slopeAt(seg + 1) * step;

  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (2 * t3 - 3 * t2 + 1) * y0 +
    (t3 - 2 * t2 + t) * m0 +
    (-2 * t3 + 3 * t2) * y1 +
    (t3 - t2) * m1
  );
}

export function calculateCameraAnchors(dimensions: CarDimensions): CarCameraAnchors {
  const { length, height, hoodHeight, hoodZ } = dimensions;
  return {
    farOffset: new THREE.Vector3(0, height * 1.56 + 0.42, -length * 1.44),
    farLookAt: new THREE.Vector3(0, height * 0.64, length * 1.15),
    nearOffset: new THREE.Vector3(0, height * 1.18 + 0.24, -length * 0.98),
    nearLookAt: new THREE.Vector3(0, height * 0.66, length * 1.32),
    hoodOffset: new THREE.Vector3(0, hoodHeight + 0.25, hoodZ + 0.08),
    hoodLookAt: new THREE.Vector3(0, hoodHeight + 0.09, length * 3.8),
  };
}

function getBodySculptSpec(id: CarId, dim: CarDimensions): BodySculptSpec {
  const halfL = dim.length * 0.5;
  const halfW = dim.width * 0.5;
  const fz = dim.frontAxleZ;
  const rz = dim.rearAxleZ;
  const gc = dim.groundClearance;
  const R = dim.wheelRadius;
  const frontArchR = R + 0.056;
  const rearArchR = R + 0.048;
  const archCY = R + 0.01;

  if (id === 'veloce') {
    // VELOCE R4: Low-slung mid-engine Italian track exotic — cab-forward, recessed center hood channel,
    // high front fender crests, deep door intake cove, dramatic wide bulging rear haunches!
    return {
      plateText: 'VR-04',
      noseSweep: 0.165,
      tailSweep: 0.06,
      frontArchR,
      rearArchR,
      archCY,
      centerTopY: [
        [halfL, 0.29],
        [halfL - 0.16, 0.47],
        [fz + 0.28, 0.58],
        [fz, 0.64],
        [dim.hoodZ, dim.hoodHeight - 0.02],
        [0.0, 0.77],
        [rz + 0.35, 0.84],
        [rz, 0.83],
        [-halfL + 0.24, 0.81],
        [-halfL, 0.77],
      ],
      fenderCrestY: [
        [halfL, 0.30],
        [halfL - 0.15, 0.52],
        [fz + 0.26, 0.69],
        [fz, 0.775],
        [dim.hoodZ + 0.05, 0.74],
        [0.05, 0.76],
        [rz + 0.38, 0.855],
        [rz - 0.02, 0.895],
        [-halfL + 0.22, 0.84],
        [-halfL, 0.79],
      ],
      shoulderY: [
        [halfL, 0.27],
        [halfL - 0.16, 0.44],
        [fz + 0.25, 0.61],
        [fz, 0.68],
        [0.32, 0.67],
        [-0.28, 0.70],
        [rz + 0.26, 0.79],
        [rz - 0.05, 0.82],
        [-halfL + 0.2, 0.77],
        [-halfL, 0.73],
      ],
      floorY: [
        [halfL, gc + 0.045],
        [halfL - 0.22, gc + 0.012],
        [fz, gc + 0.012],
        [rz, gc + 0.012],
        [-halfL + 0.32, gc + 0.025],
        [-halfL + 0.08, 0.25],
        [-halfL, 0.31],
      ],
      halfWTop: [
        [halfL, halfW * 0.54],
        [halfL - 0.16, halfW * 0.74],
        [fz + 0.22, halfW * 0.83],
        [fz, halfW * 0.85],
        [0.25, halfW * 0.79],
        [-0.35, halfW * 0.79],
        [rz + 0.22, halfW * 0.89],
        [rz - 0.06, halfW * 0.92],
        [-halfL + 0.22, halfW * 0.86],
        [-halfL, halfW * 0.80],
      ],
      halfWShoulder: [
        [halfL, halfW * 0.64],
        [halfL - 0.16, halfW * 0.84],
        [fz + 0.22, halfW * 0.94],
        [fz, halfW * 0.97],
        [0.22, halfW * 0.87], // coke-bottle waist pinch
        [-0.28, halfW * 0.88],
        [rz + 0.24, halfW * 1.01], // dramatic mid-engine haunch swell
        [rz - 0.06, halfW * 1.045],
        [-halfL + 0.2, halfW * 0.96],
        [-halfL, halfW * 0.89],
      ],
      halfWMid: [
        [halfL, halfW * 0.70],
        [halfL - 0.15, halfW * 0.88],
        [fz + 0.2, halfW * 0.98],
        [fz, halfW * 1.01],
        [0.2, halfW * 0.89], // narrow sculpted doors
        [-0.25, halfW * 0.91],
        [rz + 0.22, halfW * 1.035],
        [rz - 0.06, halfW * 1.06], // bulging supercar rear hips (+19% wider than door waist!)
        [-halfL + 0.2, halfW * 0.97],
        [-halfL, halfW * 0.90],
      ],
      halfWLow: [
        [halfL, halfW * 0.66],
        [halfL - 0.16, halfW * 0.84],
        [fz, halfW * 0.94],
        [0.0, halfW * 0.86],
        [rz, halfW * 0.98],
        [-halfL + 0.2, halfW * 0.90],
        [-halfL, halfW * 0.83],
      ],
      coveDepth: [
        [halfL, 0],
        [fz - 0.25, 0],
        [0.45, 0.055],
        [-0.12, 0.095], // deep mid-engine side scoop cove
        [rz + 0.44, 0.105],
        [rz + 0.22, 0.02],
        [rz, 0],
        [-halfL, 0],
      ],
      cabinFrontZ: dim.hoodZ - 0.07, // 0.51 — strictly behind hood cam at 0.66
      roofFrontZ: -0.02,
      roofPeakZ: -0.35,
      roofRearZ: -0.76,
      glassRearZ: -1.48,
      cabinBaseW: dim.width * 0.76,
      cabinTopW: dim.width * 0.54,
      roofCrown: 0.036,
      doubleBubble: 0.012,
      headlightY: 0.54,
      taillightY: 0.70,
      deckRearY: 0.81,
      rearDiffuserY: gc + 0.105,
    };
  }

  if (id === 'magnum') {
    // MAGNUM V10: Long-hood widebody muscle super-GT — towering sculpted V10 power dome hood,
    // tight pushed-back fighter canopy, colossal ultra-wide rear haunches!
    return {
      plateText: 'MG-10',
      noseSweep: 0.115,
      tailSweep: 0.055,
      frontArchR,
      rearArchR,
      archCY,
      centerTopY: [
        [halfL, 0.36],
        [halfL - 0.16, 0.60],
        [fz + 0.24, 0.77],
        [fz, 0.83], // tall muscular V10 power bulge!
        [0.75, 0.86],
        [dim.hoodZ, dim.hoodHeight - 0.015],
        [-0.45, 0.88],
        [rz + 0.1, 0.90],
        [-halfL + 0.26, 0.86],
        [-halfL, 0.82],
      ],
      fenderCrestY: [
        [halfL, 0.35],
        [halfL - 0.15, 0.61],
        [fz + 0.24, 0.78],
        [fz, 0.845],
        [0.65, 0.835],
        [dim.hoodZ, 0.845],
        [-0.45, 0.88],
        [rz + 0.24, 0.94],
        [rz - 0.04, 0.97], // towering rear muscle haunches!
        [-halfL + 0.22, 0.89],
        [-halfL, 0.84],
      ],
      shoulderY: [
        [halfL, 0.32],
        [halfL - 0.16, 0.52],
        [fz + 0.22, 0.69],
        [fz, 0.745],
        [0.35, 0.74],
        [-0.42, 0.78],
        [rz + 0.2, 0.85],
        [rz - 0.05, 0.875],
        [-halfL + 0.22, 0.82],
        [-halfL, 0.77],
      ],
      floorY: [
        [halfL, gc + 0.05],
        [halfL - 0.22, gc + 0.014],
        [fz, gc + 0.014],
        [rz, gc + 0.014],
        [-halfL + 0.34, gc + 0.03],
        [-halfL + 0.09, 0.27],
        [-halfL, 0.34],
      ],
      halfWTop: [
        [halfL, halfW * 0.64],
        [halfL - 0.16, halfW * 0.80],
        [fz + 0.2, halfW * 0.86],
        [fz, halfW * 0.88],
        [0.1, halfW * 0.82],
        [-0.45, halfW * 0.83],
        [rz + 0.2, halfW * 0.93],
        [rz - 0.08, halfW * 0.95],
        [-halfL + 0.22, halfW * 0.89],
        [-halfL, halfW * 0.84],
      ],
      halfWShoulder: [
        [halfL, halfW * 0.74],
        [halfL - 0.16, halfW * 0.89],
        [fz + 0.2, halfW * 0.97],
        [fz, halfW * 0.995],
        [0.05, halfW * 0.89],
        [-0.48, halfW * 0.91],
        [rz + 0.22, halfW * 1.035],
        [rz - 0.08, halfW * 1.065],
        [-halfL + 0.22, halfW * 0.99],
        [-halfL, halfW * 0.92],
      ],
      halfWMid: [
        [halfL, halfW * 0.78],
        [halfL - 0.15, halfW * 0.92],
        [fz + 0.18, halfW * 1.00],
        [fz, halfW * 1.025],
        [0.0, halfW * 0.91], // tight muscle waist
        [-0.48, halfW * 0.93],
        [rz + 0.2, halfW * 1.055],
        [rz - 0.08, halfW * 1.08], // colossal widebody rear haunches (+18.6% over waist!)
        [-halfL + 0.22, halfW * 1.00],
        [-halfL, halfW * 0.94],
      ],
      halfWLow: [
        [halfL, halfW * 0.74],
        [halfL - 0.16, halfW * 0.88],
        [fz, halfW * 0.96],
        [-0.1, halfW * 0.89],
        [rz, halfW * 1.01],
        [-halfL + 0.22, halfW * 0.93],
        [-halfL, halfW * 0.87],
      ],
      coveDepth: [
        [halfL, 0],
        [fz - 0.26, 0],
        [0.55, 0.068], // sculpted front-fender extractor groove running down doors
        [-0.15, 0.072],
        [rz + 0.45, 0.05],
        [rz + 0.15, 0],
        [-halfL, 0],
      ],
      cabinFrontZ: dim.hoodZ - 0.07, // 0.09 — strictly behind hood cam at 0.24
      roofFrontZ: -0.45,
      roofPeakZ: -0.82,
      roofRearZ: -1.32,
      glassRearZ: -1.88,
      cabinBaseW: dim.width * 0.75,
      cabinTopW: dim.width * 0.54,
      roofCrown: 0.034,
      doubleBubble: 0.008,
      headlightY: 0.60,
      taillightY: 0.74,
      deckRearY: 0.86,
      rearDiffuserY: gc + 0.115,
    };
  }

  // STRADA S6: Sensual European AWD fastback grand tourer — sweeping sculpted hood,
  // organic flowing coupe fenders, refined side character scallop, wide poised Porsche/Aston hips!
  return {
    plateText: 'ST-06',
    noseSweep: 0.145,
    tailSweep: 0.068,
    frontArchR,
    rearArchR,
    archCY,
    centerTopY: [
      [halfL, 0.33],
      [halfL - 0.16, 0.54],
      [fz + 0.25, 0.69],
      [fz, 0.755],
      [dim.hoodZ, dim.hoodHeight - 0.015],
      [-0.2, 0.84],
      [rz + 0.15, 0.88],
      [-halfL + 0.24, 0.845],
      [-halfL, 0.80],
    ],
    fenderCrestY: [
      [halfL, 0.33],
      [halfL - 0.15, 0.56],
      [fz + 0.25, 0.74],
      [fz, 0.815],
      [dim.hoodZ, 0.80],
      [-0.2, 0.84],
      [rz + 0.26, 0.905],
      [rz - 0.04, 0.93],
      [-halfL + 0.22, 0.865],
      [-halfL, 0.81],
    ],
    shoulderY: [
      [halfL, 0.30],
      [halfL - 0.16, 0.48],
      [fz + 0.24, 0.65],
      [fz, 0.72],
      [0.2, 0.72],
      [-0.35, 0.75],
      [rz + 0.2, 0.82],
      [rz - 0.06, 0.84],
      [-halfL + 0.2, 0.79],
      [-halfL, 0.745],
    ],
    floorY: [
      [halfL, gc + 0.048],
      [halfL - 0.22, gc + 0.014],
      [fz, gc + 0.014],
      [rz, gc + 0.014],
      [-halfL + 0.32, gc + 0.028],
      [-halfL + 0.08, 0.26],
      [-halfL, 0.32],
    ],
    halfWTop: [
      [halfL, halfW * 0.58],
      [halfL - 0.16, halfW * 0.76],
      [fz + 0.22, halfW * 0.84],
      [fz, halfW * 0.86],
      [0.15, halfW * 0.81],
      [-0.4, halfW * 0.82],
      [rz + 0.2, halfW * 0.90],
      [rz - 0.06, halfW * 0.92],
      [-halfL + 0.22, halfW * 0.85],
      [-halfL, halfW * 0.79],
    ],
    halfWShoulder: [
      [halfL, halfW * 0.68],
      [halfL - 0.16, halfW * 0.86],
      [fz + 0.22, halfW * 0.95],
      [fz, halfW * 0.98],
      [0.1, halfW * 0.90],
      [-0.35, halfW * 0.91],
      [rz + 0.22, halfW * 1.015],
      [rz - 0.06, halfW * 1.04],
      [-halfL + 0.22, halfW * 0.96],
      [-halfL, halfW * 0.88],
    ],
    halfWMid: [
      [halfL, halfW * 0.73],
      [halfL - 0.15, halfW * 0.90],
      [fz + 0.2, halfW * 0.985],
      [fz, halfW * 1.01],
      [0.05, halfW * 0.92],
      [-0.35, halfW * 0.93],
      [rz + 0.2, halfW * 1.035],
      [rz - 0.06, halfW * 1.055], // poised muscular GT haunches (+15% over waist!)
      [-halfL + 0.22, halfW * 0.97],
      [-halfL, halfW * 0.89],
    ],
    halfWLow: [
      [halfL, halfW * 0.69],
      [halfL - 0.16, halfW * 0.86],
      [fz, halfW * 0.95],
      [0.0, halfW * 0.89],
      [rz, halfW * 0.99],
      [-halfL + 0.22, halfW * 0.91],
      [-halfL, halfW * 0.83],
    ],
    coveDepth: [
      [halfL, 0],
      [fz - 0.25, 0],
      [0.35, 0.048],
      [-0.25, 0.056],
      [rz + 0.42, 0.038],
      [rz + 0.15, 0],
      [-halfL, 0],
    ],
    cabinFrontZ: dim.hoodZ - 0.07, // 0.43 — strictly behind hood cam at 0.58
    roofFrontZ: -0.14,
    roofPeakZ: -0.52,
    roofRearZ: -1.18,
    glassRearZ: -1.86,
    cabinBaseW: dim.width * 0.77,
    cabinTopW: dim.width * 0.56,
    roofCrown: 0.038,
    doubleBubble: 0.0,
    headlightY: 0.57,
    taillightY: 0.73,
    deckRearY: 0.84,
    rearDiffuserY: gc + 0.105,
  };
}

// ============================================================================
// PROCEDURAL AUTOMOTIVE TEXTURES
// ============================================================================

function createCarbonTexture(tracker: ResourceTracker): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#171a22';
    ctx.fillRect(0, 0, 64, 64);
    const cell = 8;
    for (let y = 0; y < 64; y += cell) {
      for (let x = 0; x < 64; x += cell) {
        const diag = ((x / cell + y / cell) & 1) === 0;
        const grad = ctx.createLinearGradient(x, y, x + cell, y + cell);
        if (diag) {
          grad.addColorStop(0, '#313846');
          grad.addColorStop(0.5, '#1d212b');
          grad.addColorStop(1, '#11141a');
        } else {
          grad.addColorStop(0, '#13161d');
          grad.addColorStop(0.5, '#272d39');
          grad.addColorStop(1, '#161a22');
        }
        ctx.fillStyle = grad;
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(14, 14);
  tex.colorSpace = THREE.SRGBColorSpace;
  return trackTex(tracker, tex);
}

function createMeshGrilleTexture(tracker: ResourceTracker): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#07090d';
    ctx.fillRect(0, 0, 128, 128);
    ctx.strokeStyle = '#252b36';
    ctx.lineWidth = 2.4;
    const step = 16;
    for (let y = -step; y < 128 + step; y += step) {
      for (let x = -step; x < 128 + step; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, y + step * 0.5);
        ctx.lineTo(x + step * 0.5, y);
        ctx.lineTo(x + step, y + step * 0.5);
        ctx.lineTo(x + step * 0.5, y + step);
        ctx.closePath();
        ctx.stroke();
      }
    }
    // Crisp metallic sheen highlights on diamond nodes
    ctx.fillStyle = '#384152';
    for (let y = 0; y < 128; y += step) {
      for (let x = 0; x < 128; x += step) {
        ctx.fillRect(x + step * 0.5 - 1, y - 1, 2, 2);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(8, 2.5);
  tex.colorSpace = THREE.SRGBColorSpace;
  return trackTex(tracker, tex);
}

function createTireTexture(tracker: ResourceTracker): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#17191f';
    ctx.fillRect(0, 0, 256, 256);

    // Circumferential semi-slick motorsport rain grooves (mapped along Lathe V)
    ctx.fillStyle = '#0d0f14';
    ctx.fillRect(0, 96, 256, 6);
    ctx.fillRect(0, 126, 256, 5);
    ctx.fillRect(0, 154, 256, 6);

    // Subtle diagonal tread shoulder sipes
    ctx.strokeStyle = '#0e1016';
    ctx.lineWidth = 3;
    for (let x = -32; x < 288; x += 16) {
      ctx.beginPath();
      ctx.moveTo(x, 76);
      ctx.lineTo(x + 12, 118);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x + 12, 138);
      ctx.lineTo(x, 180);
      ctx.stroke();
    }

    // Subtle sidewall shoulder banding & fine concentric molded rubber rings
    ctx.strokeStyle = 'rgba(56, 62, 74, 0.35)';
    ctx.lineWidth = 2;
    for (const sy of [34, 48, 60, 196, 208, 222]) {
      ctx.beginPath();
      ctx.moveTo(0, sy);
      ctx.lineTo(256, sy);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.repeat.set(3, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return trackTex(tracker, tex);
}

function createBrakeRotorTexture(tracker: ResourceTracker): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const cx = 64;
    const cy = 64;
    ctx.fillStyle = '#a2abb8';
    ctx.fillRect(0, 0, 128, 128);

    // Concentric machined rotor grooves
    for (let r = 24; r <= 62; r += 2) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = r % 4 === 0 ? '#c4ccd8' : '#7b8391';
      ctx.lineWidth = 1.25;
      ctx.stroke();
    }

    // Center hub hat
    ctx.beginPath();
    ctx.arc(cx, cy, 22, 0, Math.PI * 2);
    ctx.fillStyle = '#252a33';
    ctx.fill();

    // Cross-drilled cooling holes in curved radial arcs
    ctx.fillStyle = '#191d24';
    const groups = 14;
    for (let i = 0; i < groups; i++) {
      const baseAngle = (i / groups) * Math.PI * 2;
      for (let j = 0; j < 3; j++) {
        const radius = 31 + j * 10;
        const angle = baseAngle + j * 0.085;
        const hx = cx + Math.cos(angle) * radius;
        const hy = cy + Math.sin(angle) * radius;
        ctx.beginPath();
        ctx.arc(hx, hy, 1.85, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return trackTex(tracker, tex);
}

function createGroundAOTexture(tracker: ResourceTracker): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const cx = size * 0.5;
    const cy = size * 0.5;

    // Broad soft elliptical chassis shadow falloff (zero rectangular edges!)
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(0.95, 1.0);
    const outer = ctx.createRadialGradient(0, 0, size * 0.12, 0, 0, size * 0.48);
    outer.addColorStop(0.0, 'rgba(0, 0, 0, 0.86)');
    outer.addColorStop(0.42, 'rgba(0, 0, 0, 0.72)');
    outer.addColorStop(0.70, 'rgba(0, 0, 0, 0.34)');
    outer.addColorStop(0.88, 'rgba(0, 0, 0, 0.08)');
    outer.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = outer;
    ctx.beginPath();
    ctx.arc(0, 0, size * 0.48, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Extra deep grounding pockets under all 4 tire contact patches
    const wheels: [number, number][] = [
      [size * 0.25, size * 0.26],
      [size * 0.75, size * 0.26],
      [size * 0.25, size * 0.74],
      [size * 0.75, size * 0.74],
    ];
    for (const [wx, wy] of wheels) {
      const wg = ctx.createRadialGradient(wx, wy, 2, wx, wy, size * 0.16);
      wg.addColorStop(0, 'rgba(0, 0, 0, 0.75)');
      wg.addColorStop(0.55, 'rgba(0, 0, 0, 0.32)');
      wg.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
      ctx.fillStyle = wg;
      ctx.beginPath();
      ctx.arc(wx, wy, size * 0.16, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  return trackTex(tracker, tex);
}

function createBrakeHaloTexture(tracker: ResourceTracker): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const cx = size * 0.5;
    const cy = size * 0.5;
    const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, size * 0.5);
    grad.addColorStop(0.0, 'rgba(255, 195, 175, 1.0)');
    grad.addColorStop(0.18, 'rgba(255, 48, 42, 0.86)');
    grad.addColorStop(0.48, 'rgba(225, 14, 24, 0.38)');
    grad.addColorStop(0.78, 'rgba(180, 6, 18, 0.09)');
    grad.addColorStop(1.0, 'rgba(140, 0, 10, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return trackTex(tracker, tex);
}

function createLicensePlateTexture(
  tracker: ResourceTracker,
  plateText: string,
  stripeColor: string
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 80;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Crisp matte-white Euro GT plate base with top warm LED plate-lamp illumination gradient
    const bg = ctx.createLinearGradient(0, 0, 0, 80);
    bg.addColorStop(0, '#ffffff');
    bg.addColorStop(0.35, '#eef2f7');
    bg.addColorStop(1, '#cfd6e2');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 256, 80);

    // Outer metallic dark bevel frame
    ctx.strokeStyle = '#1b2029';
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, 250, 74);

    // Left Euro/Motorsport GT stripe band
    ctx.fillStyle = '#163578';
    ctx.fillRect(6, 6, 30, 68);
    ctx.fillStyle = stripeColor;
    ctx.fillRect(6, 6, 30, 14);
    ctx.fillStyle = '#eef4ff';
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('GT', 21, 56);

    // Crisp embossed dark registration text (VR-04, ST-06, MG-10)
    ctx.fillStyle = '#12151c';
    ctx.font = '900 44px "JetBrains Mono", "Consolas", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(plateText, 145, 43);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return trackTex(tracker, tex);
}

function createBeamGradientTexture(tracker: ResourceTracker): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0.0, 'rgba(235, 246, 255, 0.94)');
    grad.addColorStop(0.18, 'rgba(225, 240, 255, 0.56)');
    grad.addColorStop(0.55, 'rgba(210, 232, 255, 0.18)');
    grad.addColorStop(1.0, 'rgba(200, 226, 255, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 128);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return trackTex(tracker, tex);
}

// ============================================================================
// TRUE 3D MULTI-STATION LOFTED AUTOMOTIVE BODYWORK (NO FLAT EXTRUDED SLABS!)
// ============================================================================

interface StationSample {
  z: number;
  inArch: boolean;
  archY: number;
  wellX: number;
  lipFlare: number;
  capScale?: number; // 1 = normal; <1 for smooth nose rounding or recessed rear fascia lip
  capZOffset?: number;
}

/**
 * Generates ~46 strictly descending longitudinal Z stations with cosine-clustered circular
 * wheel-arch stations so wheel openings follow exact smooth circles without clipping.
 */
function buildBodyStationList(dim: CarDimensions, sculpt: BodySculptSpec): StationSample[] {
  const halfL = dim.length * 0.5;
  const fz = dim.frontAxleZ;
  const rz = dim.rearAxleZ;
  const fR = sculpt.frontArchR;
  const rR = sculpt.rearArchR;
  const archCY = sculpt.archCY;
  const frontWellX = Math.max(0.36, dim.frontTrack * 0.5 - dim.wheelWidth * 0.5 - 0.17);
  const rearWellX = Math.max(0.42, dim.rearTrack * 0.5 - dim.wheelWidth * 0.5 - 0.09);

  const stations: StationSample[] = [];
  const pushRegular = (z: number, capScale = 1, capZOffset = 0) => {
    stations.push({
      z,
      inArch: false,
      archY: 0,
      wellX: 0,
      lipFlare: 0,
      capScale,
      capZOffset,
    });
  };

  // 1. Sculpted rounded front nose stations (6 stations from +halfL down to front arch)
  const fArchStart = fz + fR + 0.036;
  pushRegular(halfL, 0.62, 0.01);
  pushRegular(halfL - 0.028, 0.88, 0);
  pushRegular(halfL - 0.085, 0.98, 0);
  const noseMid1 = lerp(halfL - 0.085, fArchStart, 0.36);
  const noseMid2 = lerp(halfL - 0.085, fArchStart, 0.72);
  pushRegular(noseMid1);
  pushRegular(noseMid2);
  pushRegular(fArchStart);

  // 2. Front circular wheel-arch stations (13 stations tracing exact smooth circular arch!)
  const pushArchStations = (axleZ: number, archR: number, wellX: number, lipPeak: number) => {
    const gc = dim.groundClearance + 0.015;
    // Smooth entry ramp from rocker sill up to equator
    stations.push({
      z: axleZ + archR + 0.008,
      inArch: true,
      archY: lerp(gc, archCY, 0.54),
      wellX,
      lipFlare: lipPeak * 0.45,
    });
    const arcSteps = 10;
    for (let k = 0; k <= arcSteps; k++) {
      const theta = lerp(0.06, Math.PI - 0.06, k / arcSteps);
      const zPos = axleZ + archR * Math.cos(theta);
      const yArc = archCY + archR * Math.sin(theta);
      const archBell = Math.sin(theta);
      stations.push({
        z: zPos,
        inArch: true,
        archY: yArc,
        wellX,
        lipFlare: lipPeak * (0.4 + 0.6 * archBell),
      });
    }
    // Smooth exit ramp back down to rocker sill
    stations.push({
      z: axleZ - archR - 0.008,
      inArch: true,
      archY: lerp(gc, archCY, 0.54),
      wellX,
      lipFlare: lipPeak * 0.45,
    });
  };

  pushArchStations(fz, fR, frontWellX, 0.026);

  // 3. Sculpted mid-body doors / coke-bottle waist / side intake cove (9 stations)
  const fArchEnd = fz - fR - 0.036;
  const rArchStart = rz + rR + 0.036;
  pushRegular(fArchEnd);
  const doorSteps = 7;
  for (let i = 1; i <= doorSteps; i++) {
    pushRegular(lerp(fArchEnd, rArchStart, i / (doorSteps + 1)));
  }
  pushRegular(rArchStart);

  // 4. Rear circular wheel-arch stations under muscular bulging rear haunches (13 stations)
  pushArchStations(rz, rR, rearWellX, 0.034);

  // 5. Rear quarter & sculpted Kammback trailing fascia (6 stations)
  const rArchEnd = rz - rR - 0.036;
  pushRegular(rArchEnd);
  pushRegular(lerp(rArchEnd, -halfL + 0.14, 0.42));
  pushRegular(lerp(rArchEnd, -halfL + 0.14, 0.84));
  pushRegular(-halfL + 0.075, 0.99, 0);
  pushRegular(-halfL + 0.018, 0.975, 0);
  // Final recessed Kammback surround rim tucked cleanly 2.6cm forward so rear fascia has real 3D inset depth!
  pushRegular(-halfL, 0.89, 0.026);

  return stations;
}

/**
 * Computes exact plan-view rear fascia surface Z coordinate at lateral X so all rear LEDs,
 * license plate, diffuser fins, and exhaust pipes hug the sculpted rear curve seamlessly.
 */
function getRearSurfaceZ(x: number, dim: CarDimensions, sculpt: BodySculptSpec): number {
  const halfL = dim.length * 0.5;
  const u = clamp(Math.abs(x) / (dim.width * 0.5), 0, 1);
  return -halfL + sculpt.tailSweep * u * u;
}

/**
 * Computes exact plan-view front nose surface Z coordinate at lateral X.
 */
function getFrontSurfaceZ(x: number, dim: CarDimensions, sculpt: BodySculptSpec): number {
  const halfL = dim.length * 0.5;
  const u = clamp(Math.abs(x) / (dim.width * 0.5), 0, 1);
  return halfL - sculpt.noseSweep * u * u;
}

/**
 * Builds a smooth 3D lofted shell from longitudinal stations × cross-section rings.
 * Splits shading normals cleanly between the glossy Class-A outer body skin (21 points across top/sides)
 * and the tucked wheel-well/underbody pan (9 points underneath) so clearcoat highlights never smear.
 */
function buildLoftedShell(
  tracker: ResourceTracker,
  dim: CarDimensions,
  sculpt: BodySculptSpec
): THREE.BufferGeometry {
  const halfL = dim.length * 0.5;
  const halfW = dim.width * 0.5;
  const stations = buildBodyStationList(dim, sculpt);
  const fSweepStart = dim.frontAxleZ + sculpt.frontArchR + 0.04;
  const rSweepStart = dim.rearAxleZ - sculpt.rearArchR - 0.04;

  // Cross-section topology:
  // Outer glossy Class-A painted strip: 21 points (index 0 = -X lower lip ... 10 = top center ... 20 = +X lower lip)
  // Underside / wheel-well tuck strip: 9 points (separate normal group to keep wheel lips razor-clean!)
  // Total = 30 cross-section points per station across ~47 stations!
  const OUTER_COUNT = 21; // -10 .. 0 .. +10
  const UNDER_COUNT = 9;  // +10b, +11, +12, +13, 14(bottom center), -13, -12, -11, -10b

  const outerRings: THREE.Vector3[][] = [];
  const underRings: THREE.Vector3[][] = [];

  for (const st of stations) {
    const zNom = st.z;
    const yCenter = evalMonotoneSpline(sculpt.centerTopY, zNom);
    const yCrest = evalMonotoneSpline(sculpt.fenderCrestY, zNom);
    const yShBase = evalMonotoneSpline(sculpt.shoulderY, zNom);
    const yFloor = evalMonotoneSpline(sculpt.floorY, zNom);
    const wTop = evalMonotoneSpline(sculpt.halfWTop, zNom);
    const wSh = evalMonotoneSpline(sculpt.halfWShoulder, zNom);
    const wMid = evalMonotoneSpline(sculpt.halfWMid, zNom);
    const wLow = evalMonotoneSpline(sculpt.halfWLow, zNom);
    const cove = evalMonotoneSpline(sculpt.coveDepth, zNom);

    const yArchBottom = st.inArch ? Math.min(st.archY, yCrest - 0.042) : yFloor + 0.026;
    const ySh = Math.max(yShBase, yArchBottom + 0.028);
    const hSide = Math.max(0.024, ySh - yArchBottom);

    const scale = st.capScale ?? 1;
    const capMidY = (yCenter + yFloor) * 0.5;

    // Build half-profile for +X side (k = 0 top center -> k = 10 outer lower lip, plus k = 11..14 underside tuck)
    const halfOuter: [number, number][] = [];
    // k = 0: Top centerline (hood valley/power bulge / rear deck center)
    halfOuter.push([0, yCenter]);
    // k = 1: Inner hood/deck crown
    halfOuter.push([wTop * 0.34, lerp(yCenter, yCrest, 0.24) + 0.008]);
    // k = 2: Mid hood-to-fender sweep
    halfOuter.push([wTop * 0.68, lerp(yCenter, yCrest, 0.72) + 0.006]);
    // k = 3: Muscular fender crest peak
    halfOuter.push([wTop, yCrest]);
    // k = 4: Smooth upper shoulder roll (creates glossy highlight ribbon!)
    halfOuter.push([lerp(wTop, wSh, 0.56), lerp(yCrest, ySh, 0.36) + 0.004]);
    // k = 5: Crisp upper beltline shoulder
    halfOuter.push([wSh, ySh]);
    // k = 6: Upper flank fullness
    halfOuter.push([lerp(wSh, wMid, 0.72) - cove * 0.16, ySh - hSide * 0.22]);
    // k = 7: Mid flank / widest hip bulge
    halfOuter.push([wMid - cove * 0.68, ySh - hSide * 0.46]);
    // k = 8: Sculpted lower door cove / aero scallop
    halfOuter.push([lerp(wMid, wLow, 0.36) - cove * 1.0, ySh - hSide * 0.70]);
    // k = 9: Lower aero flare / wheel-arch eyebrow curve
    halfOuter.push([
      lerp(wMid, wLow, 0.72) - cove * 0.35 + st.lipFlare * 0.65,
      ySh - hSide * 0.88,
    ]);
    // k = 10: Outer rocker edge / wheel-arch outer lip
    const lipX = st.inArch ? wMid + st.lipFlare : wLow;
    halfOuter.push([lipX, yArchBottom]);

    // Underside / wheel-well return (k = 10b .. 14)
    const halfUnder: [number, number][] = [];
    if (st.inArch) {
      halfUnder.push([lipX, yArchBottom]);
      halfUnder.push([Math.max(st.wellX + 0.02, lipX - 0.028), yArchBottom + 0.01]);
      halfUnder.push([st.wellX, Math.max(yFloor + 0.02, yArchBottom - 0.012)]);
      halfUnder.push([st.wellX, yFloor]);
      halfUnder.push([0, yFloor]);
    } else {
      halfUnder.push([lipX, yArchBottom]);
      halfUnder.push([Math.max(0.05, lipX - 0.035), yFloor]);
      halfUnder.push([lipX * 0.66, yFloor]);
      halfUnder.push([lipX * 0.33, yFloor]);
      halfUnder.push([0, yFloor]);
    }

    // Plan-view nose sweep & rear boat-tail curvature (strictly outside wheel arches!)
    const fBlend = smoothstep(fSweepStart, halfL, zNom);
    const rBlend = smoothstep(rSweepStart, -halfL, zNom);

    const toVec = (xRaw: number, yRaw: number, sign: number): THREE.Vector3 => {
      const xScaled = xRaw * scale;
      const yScaled = capMidY + (yRaw - capMidY) * (0.28 + 0.72 * scale);
      const uLat = clamp(xRaw / halfW, 0, 1);
      const dzPlan =
        -sculpt.noseSweep * fBlend * uLat * uLat +
        sculpt.tailSweep * rBlend * uLat * uLat +
        (st.capZOffset ?? 0);
      return new THREE.Vector3(sign * xScaled, yScaled, zNom + dzPlan);
    };

    // Assemble symmetric outer ring going in +T_j direction (from -X lip -> top center -> +X lip)
    // Winding check: T_j at top center points toward +X; T_i goes +Z -> -Z; T_j x T_i = +Y (OUTWARD!)
    const outerRing: THREE.Vector3[] = [];
    for (let k = 10; k >= 1; k--) {
      outerRing.push(toVec(halfOuter[k][0], halfOuter[k][1], -1));
    }
    outerRing.push(toVec(halfOuter[0][0], halfOuter[0][1], 1));
    for (let k = 1; k <= 10; k++) {
      outerRing.push(toVec(halfOuter[k][0], halfOuter[k][1], 1));
    }
    outerRings.push(outerRing);

    // Assemble underside ring going in +T_j direction (+X lip -> bottom center -> -X lip)
    // Winding check: T_j at bottom center points toward -X; T_j x T_i = (-X) x (-Z) = -Y (OUTWARD!)
    const underRing: THREE.Vector3[] = [];
    for (let k = 0; k <= 4; k++) {
      underRing.push(toVec(halfUnder[k][0], halfUnder[k][1], 1));
    }
    for (let k = 3; k >= 0; k--) {
      underRing.push(toVec(halfUnder[k][0], halfUnder[k][1], -1));
    }
    underRings.push(underRing);
  }

  // Pack vertex buffers with clean split-normal groups:
  // Group A: Outer glossy Class-A body skin
  // Group B: Tucked wheel-wells & underbody pan
  // Group C: Rounded nose closeout fan & recessed rear Kammback closeout fan
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const appendStrip = (rings: THREE.Vector3[][], ringLen: number, vScale: number) => {
    const baseVertex = positions.length / 3;
    const numSt = rings.length;
    for (let i = 0; i < numSt; i++) {
      const vCoord = (i / Math.max(1, numSt - 1)) * vScale;
      for (let j = 0; j < ringLen; j++) {
        const p = rings[i][j];
        positions.push(p.x, p.y, p.z);
        uvs.push(j / Math.max(1, ringLen - 1), vCoord);
      }
    }
    for (let i = 0; i < numSt - 1; i++) {
      for (let j = 0; j < ringLen - 1; j++) {
        const a = baseVertex + i * ringLen + j;
        const b = a + 1;
        const d = a + ringLen;
        const c = d + 1;
        indices.push(a, b, d);
        indices.push(b, c, d);
      }
    }
  };

  appendStrip(outerRings, OUTER_COUNT, 2.0);
  appendStrip(underRings, UNDER_COUNT, 2.0);

  // Helper to build a closed cap fan with separate flat/beveled normals
  const appendCap = (
    outerRing: THREE.Vector3[],
    underRing: THREE.Vector3[],
    facingForward: boolean,
    centerZOffset: number
  ) => {
    // Combine outerRing (-X lip -> top -> +X lip) + underRing (+X lip -> bottom -> -X lip) into closed loop
    const loop: THREE.Vector3[] = [];
    for (let j = 0; j < outerRing.length; j++) loop.push(outerRing[j]);
    for (let j = 1; j < underRing.length - 1; j++) loop.push(underRing[j]);

    const center = new THREE.Vector3();
    for (const p of loop) center.add(p);
    center.divideScalar(loop.length);
    center.z += centerZOffset;

    const baseIdx = positions.length / 3;
    positions.push(center.x, center.y, center.z);
    uvs.push(0.5, 0.5);
    for (let j = 0; j < loop.length; j++) {
      const p = loop[j];
      positions.push(p.x, p.y, p.z);
      uvs.push(0.5 + p.x / dim.width, 0.5 + p.y / dim.height);
    }

    const n = loop.length;
    for (let j = 0; j < n; j++) {
      const cur = baseIdx + 1 + j;
      const nxt = baseIdx + 1 + ((j + 1) % n);
      if (facingForward) {
        // Front cap normal points +Z
        indices.push(baseIdx, nxt, cur);
      } else {
        // Rear cap normal points -Z
        indices.push(baseIdx, cur, nxt);
      }
    }
  };

  appendCap(outerRings[0], underRings[0], true, 0.014);
  appendCap(
    outerRings[outerRings.length - 1],
    underRings[underRings.length - 1],
    false,
    0.008
  );

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return trackGeo(tracker, geo);
}

/**
 * Builds a sleek sculpted 3D curved wheel-arch lip molding conforming to the curved fender side.
 */
function buildSculptedArchLip(
  tracker: ResourceTracker,
  archR: number,
  archCY: number,
  axleZ: number,
  sculpt: BodySculptSpec,
  sideSign: number,
  flareOut: number
): THREE.BufferGeometry {
  const arcSteps = 22;
  const startAngle = -0.26;
  const endAngle = Math.PI + 0.26;
  const crossPts = 5; // inner well edge -> outer arch rim -> rolled peak -> upper blend -> tucked back

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= arcSteps; i++) {
    const t = i / arcSteps;
    const angle = lerp(startAngle, endAngle, t);
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const zBase = axleZ + archR * cosA;
    const wBase = evalMonotoneSpline(sculpt.halfWMid, zBase);
    // Taper lip slightly toward bottom tips for organic automotive integration
    const bell = smoothstep(0, 0.22, t) * smoothstep(1, 0.78, t);
    const lipW = flareOut * (0.55 + 0.45 * bell);
    const radialThick = 0.044 * (0.65 + 0.35 * bell);

    const ringProfile: [number, number][] = [
      // [radial offset from archR, lateral X offset from wBase]
      [-0.004, -0.022],
      [0.0, lipW * 0.82],
      [radialThick * 0.42, lipW],
      [radialThick * 0.85, lipW * 0.48],
      [radialThick * 1.15, -0.015],
    ];

    for (let j = 0; j < crossPts; j++) {
      const [dr, dx] = ringProfile[j];
      const r = archR + dr;
      const z = axleZ + r * cosA;
      const y = Math.max(0.115, archCY + r * sinA);
      const x = sideSign * (wBase + dx);
      positions.push(x, y, z);
      uvs.push(t, j / (crossPts - 1));
    }
  }

  for (let i = 0; i < arcSteps; i++) {
    for (let j = 0; j < crossPts - 1; j++) {
      const a = i * crossPts + j;
      const b = a + 1;
      const d = a + crossPts;
      const c = d + 1;
      if (sideSign > 0) {
        indices.push(a, d, b);
        indices.push(b, d, c);
      } else {
        indices.push(a, b, d);
        indices.push(b, c, d);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return trackGeo(tracker, geo);
}

/**
 * Builds a true 3D lofted teardrop automotive greenhouse canopy (curved wraparound windshield,
 * arched/double-bubble roof, tapered fastback rear glass).
 */
function buildGreenhouseLoft(
  tracker: ResourceTracker,
  dim: CarDimensions,
  sculpt: BodySculptSpec
): { glassGeo: THREE.BufferGeometry; roofCapGeo: THREE.BufferGeometry } {
  const numStations = 22;
  const ringPts = 21; // -X sill -> curved side window -> roof dome -> +X side window -> +X sill

  const zStart = sculpt.cabinFrontZ;
  const zEnd = sculpt.glassRearZ;
  const roofPeakH = dim.height - sculpt.roofCrown * 0.45;
  const baseHFront = evalMonotoneSpline(sculpt.centerTopY, zStart) - 0.035;
  const baseHRear = evalMonotoneSpline(sculpt.centerTopY, zEnd) - 0.035;

  // Longitudinal roofline height curve
  const roofKnots: SplineKnot[] = [
    [zStart, baseHFront + 0.015],
    [lerp(zStart, sculpt.roofFrontZ, 0.5), lerp(baseHFront, roofPeakH, 0.58)],
    [sculpt.roofFrontZ, roofPeakH - 0.022],
    [sculpt.roofPeakZ, roofPeakH + 0.012],
    [sculpt.roofRearZ, roofPeakH - 0.032],
    [lerp(sculpt.roofRearZ, zEnd, 0.5), lerp(roofPeakH - 0.032, baseHRear, 0.48)],
    [zEnd, baseHRear + 0.015],
  ];

  // Teardrop plan-view width curve (widest behind driver shoulders, gracefully tapered at nose & fastback tail!)
  const baseHalfW = sculpt.cabinBaseW * 0.5;
  const topHalfW = sculpt.cabinTopW * 0.5;
  const widthScaleKnots: SplineKnot[] = [
    [zStart, 0.80],
    [sculpt.roofFrontZ, 0.98],
    [sculpt.roofPeakZ, 1.0],
    [sculpt.roofRearZ, 0.90],
    [lerp(sculpt.roofRearZ, zEnd, 0.55), 0.78],
    [zEnd, 0.64],
  ];

  const evalRing = (
    zNom: number,
    yExpand: number,
    wExpand: number,
    thetaStart: number,
    thetaEnd: number,
    pts: number
  ): THREE.Vector3[] => {
    const yBase = lerp(baseHFront, baseHRear, clamp((zStart - zNom) / (zStart - zEnd), 0, 1));
    const yTop = evalMonotoneSpline(roofKnots, zNom) + yExpand;
    const h = Math.max(0.012, yTop - yBase);
    const wScale = evalMonotoneSpline(widthScaleKnots, zNom);
    const wBot = baseHalfW * wScale + wExpand;
    const wTop = topHalfW * wScale + wExpand;

    // Wraparound windshield & curved fastback plan-view bulge
    const frontFactor = smoothstep(sculpt.roofFrontZ, zStart, zNom);
    const rearFactor = smoothstep(sculpt.roofRearZ, zEnd, zNom);

    const ring: THREE.Vector3[] = [];
    for (let j = 0; j < pts; j++) {
      const s = j / (pts - 1); // 0 (-X) .. 0.5 (top) .. 1 (+X)
      const angle = lerp(thetaStart, thetaEnd, s); // e.g., -PI/2 (-X) -> 0 (top) -> +PI/2 (+X)
      const sinA = Math.sin(angle); // -1 .. 0 .. +1
      const cosA = Math.cos(angle); // 0 .. 1 .. 0
      const absSin = Math.abs(sinA);
      // Superellipse profile gives graceful curved automotive side glass & smoothly arched roof shoulders
      const yFrac = Math.pow(Math.max(0, cosA), 0.78);
      const wHere = lerp(wBot, wTop, Math.pow(yFrac, 1.05));
      const x = Math.sign(sinA) * wHere * Math.pow(absSin, 0.84);

      // Smooth crown dome + optional subtle motorsport double-bubble relief on roof
      const doubleBubbleDip =
        sculpt.doubleBubble > 0
          ? -sculpt.doubleBubble *
            Math.exp(-Math.pow(absSin / 0.24, 2)) *
            smoothstep(0.65, 0.98, yFrac) *
            (1 - frontFactor) *
            (1 - rearFactor)
          : 0;

      const y =
        yBase +
        h * yFrac +
        sculpt.roofCrown * (1 - absSin * absSin) * smoothstep(0.35, 1.0, yFrac) +
        doubleBubbleDip;

      // Wraparound panoramic glass curve in Z
      const dzWrap =
        -0.11 * frontFactor * absSin * absSin + 0.095 * rearFactor * absSin * absSin;

      ring.push(new THREE.Vector3(x, y, zNom + dzWrap));
    }
    return ring;
  };

  const buildPatch = (
    zList: number[],
    thetaStart: number,
    thetaEnd: number,
    pts: number,
    yExpand: number,
    wExpand: number,
    taperEnds = false
  ): THREE.BufferGeometry => {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    for (let i = 0; i < zList.length; i++) {
      const v = i / Math.max(1, zList.length - 1);
      const endScale = taperEnds ? smoothstep(0, 0.12, v) * smoothstep(1, 0.88, v) : 1;
      const ring = evalRing(
        zList[i],
        yExpand * (0.25 + 0.75 * endScale),
        wExpand * (0.25 + 0.75 * endScale),
        thetaStart,
        thetaEnd,
        pts
      );
      for (let j = 0; j < pts; j++) {
        const p = ring[j];
        positions.push(p.x, p.y, p.z);
        uvs.push(j / (pts - 1), v);
      }
    }

    for (let i = 0; i < zList.length - 1; i++) {
      for (let j = 0; j < pts - 1; j++) {
        const a = i * pts + j;
        const b = a + 1;
        const d = a + pts;
        const c = d + 1;
        indices.push(a, b, d);
        indices.push(b, c, d);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return trackGeo(tracker, geo);
  };

  // Full teardrop glass canopy
  const glassZs: number[] = [];
  for (let i = 0; i < numStations; i++) {
    glassZs.push(lerp(zStart, zEnd, i / (numStations - 1)));
  }
  const glassGeo = buildPatch(glassZs, -Math.PI * 0.5, Math.PI * 0.5, ringPts, 0, 0);

  // Seamless sculpted roof panel hugging the upper dome cleanly (+0.011m proud of glass!)
  const roofZs: number[] = [];
  const roofStart = sculpt.roofFrontZ + 0.06;
  const roofEnd = sculpt.roofRearZ - 0.05;
  for (let i = 0; i < 12; i++) {
    roofZs.push(lerp(roofStart, roofEnd, i / 11));
  }
  const roofCapGeo = buildPatch(
    roofZs,
    -Math.PI * 0.27,
    Math.PI * 0.27,
    13,
    0.011,
    0.012,
    true
  );

  return { glassGeo, roofCapGeo };
}

/**
 * Adds a dark sculpted cockpit silhouette inside the semi-transparent teardrop greenhouse:
 * dashboard cowl, steering wheel, twin bolstered racing bucket seats, and tubular motorsport rollbar!
 */
function buildCockpitInterior(
  tracker: ResourceTracker,
  chassis: THREE.Group,
  dim: CarDimensions,
  sculpt: BodySculptSpec,
  darkMat: THREE.Material,
  seatAccentMat: THREE.Material,
  rollbarMat: THREE.Material
): void {
  const cabinCenterZ = (sculpt.roofFrontZ + sculpt.roofRearZ) * 0.5;
  const floorY = evalMonotoneSpline(sculpt.centerTopY, cabinCenterZ) - 0.14;
  const roofH = dim.height - 0.08;

  // Interior dark tub floor & sleek recessed dashboard cowl (strictly inside tinted windshield!)
  const dashGeo = trackGeo(
    tracker,
    new THREE.BoxGeometry(sculpt.cabinTopW * 0.68, 0.08, 0.18)
  );
  const dash = new THREE.Mesh(dashGeo, darkMat);
  dash.position.set(0, floorY + 0.09, sculpt.roofFrontZ + 0.05);
  lockNoCastShadow(dash);
  chassis.add(dash);

  // Driver steering wheel (+X left-hand drive, tucked neatly behind windshield)
  const steerGeo = trackGeo(tracker, new THREE.TorusGeometry(0.105, 0.014, 8, 18));
  const steer = new THREE.Mesh(steerGeo, darkMat);
  steer.position.set(0.21, floorY + 0.19, sculpt.roofFrontZ - 0.08);
  steer.rotation.x = -0.35;
  lockNoCastShadow(steer);
  chassis.add(steer);

  // Twin sculpted motorsport bucket seats with angled backrests & headrests
  const seatBackGeo = trackGeo(tracker, new THREE.BoxGeometry(0.27, 0.42, 0.075));
  const headrestGeo = trackGeo(tracker, new THREE.BoxGeometry(0.17, 0.13, 0.07));
  const bolsterGeo = trackGeo(tracker, new THREE.BoxGeometry(0.055, 0.34, 0.11));
  const harnessTrimGeo = trackGeo(tracker, new THREE.BoxGeometry(0.14, 0.032, 0.082));

  const seatZ = sculpt.roofPeakZ - 0.12;
  for (const sgn of [-1, 1]) {
    const seatGroup = new THREE.Group();
    seatGroup.position.set(sgn * 0.23, floorY + 0.24, seatZ);
    seatGroup.rotation.x = -0.26;

    const back = new THREE.Mesh(seatBackGeo, darkMat);
    lockNoCastShadow(back);
    seatGroup.add(back);

    const head = new THREE.Mesh(headrestGeo, darkMat);
    head.position.set(0, 0.25, 0.01);
    lockNoCastShadow(head);
    seatGroup.add(head);

    const trim = new THREE.Mesh(harnessTrimGeo, seatAccentMat);
    trim.position.set(0, 0.14, 0.0);
    lockNoCastShadow(trim);
    seatGroup.add(trim);

    for (const bs of [-1, 1]) {
      const bolster = new THREE.Mesh(bolsterGeo, darkMat);
      bolster.position.set(bs * 0.145, -0.02, 0.04);
      lockNoCastShadow(bolster);
      seatGroup.add(bolster);
    }
    chassis.add(seatGroup);
  }

  // Tubular motorsport half-cage rollbar hoop & diagonal cross-brace (clearly visible from rear chase cam!)
  const hoopZ = sculpt.roofRearZ + 0.05;
  const hoopHalfW = sculpt.cabinTopW * 0.41;
  const hoopTopY = Math.min(roofH - 0.05, floorY + 0.48);
  const tubeR = 0.018;

  const hoopPts = [
    new THREE.Vector3(-hoopHalfW, floorY + 0.06, hoopZ),
    new THREE.Vector3(-hoopHalfW * 0.94, hoopTopY - 0.06, hoopZ),
    new THREE.Vector3(-hoopHalfW * 0.72, hoopTopY, hoopZ),
    new THREE.Vector3(hoopHalfW * 0.72, hoopTopY, hoopZ),
    new THREE.Vector3(hoopHalfW * 0.94, hoopTopY - 0.06, hoopZ),
    new THREE.Vector3(hoopHalfW, floorY + 0.06, hoopZ),
  ];
  const hoopCurve = new THREE.CatmullRomCurve3(hoopPts);
  const hoopGeo = trackGeo(tracker, new THREE.TubeGeometry(hoopCurve, 20, tubeR, 8, false));
  const hoop = new THREE.Mesh(hoopGeo, rollbarMat);
  lockNoCastShadow(hoop);
  chassis.add(hoop);

  // Diagonal rollbar cross-brace
  const diagCurve = new THREE.LineCurve3(
    new THREE.Vector3(-hoopHalfW * 0.8, hoopTopY - 0.02, hoopZ),
    new THREE.Vector3(hoopHalfW * 0.85, floorY + 0.12, hoopZ)
  );
  const diagGeo = trackGeo(tracker, new THREE.TubeGeometry(diagCurve, 4, tubeR * 0.85, 8, false));
  const diag = new THREE.Mesh(diagGeo, rollbarMat);
  lockNoCastShadow(diag);
  chassis.add(diag);
}

/**
 * Helper to create a swept curved 3D airfoil / wing blade or sculpted ducktail along a lateral curve!
 */
function buildCurvedAirfoilWing(
  tracker: ResourceTracker,
  span: number,
  chord: number,
  thickness: number,
  archY: number,
  sweepZ: number,
  tiltPitch: number
): THREE.BufferGeometry {
  const spanSegs = 16;
  const profilePts = 14; // closed airfoil loop around chord

  // Smooth NACA-inspired cambered motorsport airfoil section (x along chord, y thickness)
  const section: [number, number][] = [];
  for (let j = 0; j < profilePts; j++) {
    const a = (j / (profilePts - 1)) * Math.PI * 2;
    const cx = Math.cos(a) * 0.5; // +0.5 leading edge (+Z) to -0.5 trailing edge (-Z)
    const upper = Math.sin(a) >= 0;
    const camber = 0.22 * (1 - 4 * cx * cx);
    const halfT = thickness * Math.sin(a) * (0.65 + 0.35 * (cx + 0.5));
    const cy = camber * thickness * (upper ? 1.15 : 0.75) + halfT;
    section.push([cx * chord, cy]);
  }

  const cosP = Math.cos(tiltPitch);
  const sinP = Math.sin(tiltPitch);

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= spanSegs; i++) {
    const u = i / spanSegs; // 0 (-X) .. 1 (+X)
    const xn = u * 2 - 1; // -1 .. +1
    const x = xn * span * 0.5;
    const dyArch = archY * (1 - xn * xn);
    const dzSweep = -sweepZ * xn * xn;
    const chordScale = 1 - 0.12 * xn * xn;

    for (let j = 0; j < profilePts; j++) {
      const zLocal = section[j][0] * chordScale;
      const yLocal = section[j][1] * chordScale;
      const zRot = zLocal * cosP - yLocal * sinP;
      const yRot = zLocal * sinP + yLocal * cosP;
      positions.push(x, yRot + dyArch, zRot + dzSweep);
      uvs.push(u, j / (profilePts - 1));
    }
  }

  for (let i = 0; i < spanSegs; i++) {
    for (let j = 0; j < profilePts - 1; j++) {
      const a = i * profilePts + j;
      const b = a + 1;
      const d = a + profilePts;
      const c = d + 1;
      indices.push(a, d, b);
      indices.push(b, d, c);
    }
  }

  // Close left (-X) and right (+X) airfoil tips cleanly so ducktails & wings are watertight
  const addTipCap = (stationIdx: number, facePositiveX: boolean) => {
    const baseOff = stationIdx * profilePts;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    const count = profilePts - 1;
    for (let j = 0; j < count; j++) {
      cx += positions[(baseOff + j) * 3];
      cy += positions[(baseOff + j) * 3 + 1];
      cz += positions[(baseOff + j) * 3 + 2];
    }
    cx /= count;
    cy /= count;
    cz /= count;

    const cIdx = positions.length / 3;
    positions.push(cx, cy, cz);
    uvs.push(0.5, 0.5);
    for (let j = 0; j < count; j++) {
      const src = (baseOff + j) * 3;
      positions.push(positions[src], positions[src + 1], positions[src + 2]);
      uvs.push(0.5, 0.5);
    }
    for (let j = 0; j < count; j++) {
      const cur = cIdx + 1 + j;
      const nxt = cIdx + 1 + ((j + 1) % count);
      if (facePositiveX) {
        indices.push(cIdx, cur, nxt);
      } else {
        indices.push(cIdx, nxt, cur);
      }
    }
  };
  addTipCap(0, false);
  addTipCap(spanSegs, true);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return trackGeo(tracker, geo);
}

// ============================================================================
// HIGH-DETAIL WHEELS, CURVED TIRES, CONCAVE MULTI-SPOKE RIMS & BRAKES
// ============================================================================

function createWheelUnit(
  tracker: ResourceTracker,
  spec: CarSpec,
  isLeft: boolean,
  isFront: boolean,
  tireMat: THREE.Material,
  rimMat: THREE.Material,
  lipMat: THREE.Material,
  rotorMat: THREE.Material,
  caliperMat: THREE.Material,
  hubDarkMat: THREE.Material,
  castShadow: boolean
): { pivotGroup: THREE.Group; spinGroup: THREE.Group } {
  const { wheelRadius: R, wheelWidth: W } = spec.dimensions;
  const sideSign = isLeft ? 1 : -1;

  const pivotGroup = new THREE.Group();
  const spinGroup = new THREE.Group();
  pivotGroup.add(spinGroup);

  // Canonical wheel face group: +Y = outboard, -Y = inboard, X-Z = wheel plane
  const faceGroup = new THREE.Group();
  faceGroup.rotation.z = isLeft ? -Math.PI * 0.5 : Math.PI * 0.5;
  spinGroup.add(faceGroup);

  const halfW = W * 0.5;
  const rimR = R * 0.73; // Crisp low-profile motorsport tire aspect ratio

  // 1. Curved-sidewall wide motorsport tire revolved around Y
  const tireProfile: THREE.Vector2[] = [
    new THREE.Vector2(rimR * 0.95, -halfW * 0.88),
    new THREE.Vector2(R * 0.91, -halfW * 0.98),
    new THREE.Vector2(R * 0.975, -halfW * 0.93),
    new THREE.Vector2(R, -halfW * 0.78),
    new THREE.Vector2(R * 1.003, 0),
    new THREE.Vector2(R, halfW * 0.78),
    new THREE.Vector2(R * 0.975, halfW * 0.93),
    new THREE.Vector2(R * 0.91, halfW * 0.98),
    new THREE.Vector2(rimR * 0.95, halfW * 0.88),
    new THREE.Vector2(rimR * 0.90, halfW * 0.66),
    new THREE.Vector2(rimR * 0.90, -halfW * 0.66),
    new THREE.Vector2(rimR * 0.95, -halfW * 0.88),
  ];
  const tireGeo = trackGeo(tracker, new THREE.LatheGeometry(tireProfile, 32));
  const tireMesh = new THREE.Mesh(tireGeo, tireMat);
  tireMesh.castShadow = castShadow;
  tireMesh.receiveShadow = true;
  faceGroup.add(tireMesh);

  // 2. Deep-concave stepped alloy rim barrel & machined outer lip
  const isDeepDish = spec.id === 'magnum';
  const dishInset = isDeepDish ? halfW * 0.26 : halfW * 0.48;
  const barrelProfile: THREE.Vector2[] = [
    new THREE.Vector2(rimR * 0.86, -halfW * 0.78),
    new THREE.Vector2(rimR * 0.94, -halfW * 0.78),
    new THREE.Vector2(rimR * 0.94, halfW * 0.84),
    new THREE.Vector2(rimR * 1.015, halfW * 0.90),
    new THREE.Vector2(rimR * 1.015, halfW * 0.78),
    new THREE.Vector2(rimR * 0.92, halfW * 0.74),
    new THREE.Vector2(rimR * 0.88, dishInset),
    new THREE.Vector2(rimR * 0.82, -halfW * 0.72),
    new THREE.Vector2(rimR * 0.86, -halfW * 0.78),
  ];
  const barrelGeo = trackGeo(tracker, new THREE.LatheGeometry(barrelProfile, 30));
  const barrelMesh = new THREE.Mesh(barrelGeo, isDeepDish ? lipMat : rimMat);
  faceGroup.add(barrelMesh);

  // Bright machined metallic outer rim lip ring
  const lipRingGeo = trackGeo(
    tracker,
    new THREE.TorusGeometry(rimR * 0.98, 0.012, 10, 32)
  );
  lipRingGeo.rotateX(Math.PI * 0.5);
  const lipRing = new THREE.Mesh(lipRingGeo, lipMat);
  lipRing.position.y = halfW * 0.86;
  faceGroup.add(lipRing);

  // 3. Recessed concave center hub, center-lock / lug bolts
  const hubY = isDeepDish ? halfW * 0.12 : halfW * 0.34;
  const hubGeo = trackGeo(
    tracker,
    new THREE.CylinderGeometry(rimR * 0.24, rimR * 0.29, W * 0.30, 18)
  );
  const hubMesh = new THREE.Mesh(hubGeo, rimMat);
  hubMesh.position.y = hubY;
  faceGroup.add(hubMesh);

  const capGeo = trackGeo(
    tracker,
    new THREE.CylinderGeometry(rimR * 0.12, rimR * 0.13, 0.028, 16)
  );
  const capMesh = new THREE.Mesh(
    capGeo,
    spec.id === 'veloce' ? caliperMat : hubDarkMat
  );
  capMesh.position.y = hubY + W * 0.15;
  faceGroup.add(capMesh);

  const lugGeo = trackGeo(tracker, new THREE.CylinderGeometry(0.008, 0.008, 0.024, 6));
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    const lug = new THREE.Mesh(lugGeo, lipMat);
    lug.position.set(
      Math.cos(a) * rimR * 0.175,
      hubY + W * 0.14,
      Math.sin(a) * rimR * 0.175
    );
    faceGroup.add(lug);
  }

  // 4. Sculpted deep-concave multi-spoke alloys with machined edge highlights
  const spokeOuterY = isDeepDish ? halfW * 0.44 : halfW * 0.76;
  const spokeInnerY = hubY + W * 0.08;
  const spokeLen = rimR * 0.77;
  const spokeTilt = Math.atan2(spokeOuterY - spokeInnerY, spokeLen);

  // Build tapered chamfered spoke geometry (narrower toward outer rim, sleek faceted cross-section)
  const buildSpokeGeo = (wBase: number, wTip: number, depth: number) => {
    const geo = new THREE.BoxGeometry(wBase, depth, spokeLen, 1, 1, 2);
    const p = geo.attributes.position;
    for (let k = 0; k < p.count; k++) {
      const z = p.getZ(k);
      const t = (z + spokeLen * 0.5) / spokeLen; // 0 inner -> 1 outer
      const wScale = lerp(1, wTip / wBase, t);
      p.setX(k, p.getX(k) * wScale);
    }
    p.needsUpdate = true;
    geo.computeVertexNormals();
    return trackGeo(tracker, geo);
  };

  if (spec.id === 'veloce') {
    // Veloce R4: Forged bronze-gold 5×2 razor Y-spokes with bright machined accent ribs
    const spokeGeo = buildSpokeGeo(0.022, 0.015, 0.022);
    for (let i = 0; i < 5; i++) {
      const baseAngle = (i / 5) * Math.PI * 2;
      for (const sgn of [-1, 1]) {
        const spoke = new THREE.Mesh(spokeGeo, rimMat);
        const midAngle = baseAngle + sgn * 0.175;
        const midR = rimR * 0.54;
        spoke.position.set(
          Math.cos(midAngle) * midR,
          (spokeInnerY + spokeOuterY) * 0.5,
          Math.sin(midAngle) * midR
        );
        spoke.rotation.order = 'YXZ';
        spoke.rotation.y = -midAngle + Math.PI * 0.5 + sgn * 0.14;
        spoke.rotation.x = -spokeTilt;
        faceGroup.add(spoke);
      }
    }
  } else if (spec.id === 'strada') {
    // Strada S6: 10 sleek directional faceted GT turbine spokes with bright diamond-cut face
    const spokeGeo = buildSpokeGeo(0.024, 0.017, 0.022);
    const accentGeo = buildSpokeGeo(0.011, 0.008, 0.006);
    for (let i = 0; i < 10; i++) {
      const angle = (i / 10) * Math.PI * 2;
      const midR = rimR * 0.55;
      const spoke = new THREE.Mesh(spokeGeo, rimMat);
      spoke.position.set(
        Math.cos(angle) * midR,
        (spokeInnerY + spokeOuterY) * 0.5,
        Math.sin(angle) * midR
      );
      spoke.rotation.order = 'YXZ';
      spoke.rotation.y = -angle + Math.PI * 0.5 + 0.11;
      spoke.rotation.x = -spokeTilt;
      faceGroup.add(spoke);

      const trim = new THREE.Mesh(accentGeo, lipMat);
      trim.position.set(
        Math.cos(angle) * midR,
        (spokeInnerY + spokeOuterY) * 0.5 + 0.011,
        Math.sin(angle) * midR
      );
      trim.rotation.copy(spoke.rotation);
      faceGroup.add(trim);
    }
  } else {
    // Magnum V10: 6×2 bold deep-concave split muscle GT spokes with polished dish rim
    const spokeGeo = buildSpokeGeo(0.026, 0.019, 0.026);
    for (let i = 0; i < 6; i++) {
      const baseAngle = (i / 6) * Math.PI * 2;
      for (const sgn of [-1, 1]) {
        const spoke = new THREE.Mesh(spokeGeo, rimMat);
        const angle = baseAngle + sgn * 0.125;
        const midR = rimR * 0.54;
        spoke.position.set(
          Math.cos(angle) * midR,
          (spokeInnerY + spokeOuterY) * 0.5,
          Math.sin(angle) * midR
        );
        spoke.rotation.order = 'YXZ';
        spoke.rotation.y = -angle + Math.PI * 0.5;
        spoke.rotation.x = -spokeTilt;
        faceGroup.add(spoke);
      }
    }
  }

  // 5. Cross-drilled metallic brake rotor (spins with wheel)
  const rotorR = R * 0.56;
  const rotorGeo = trackGeo(
    tracker,
    new THREE.CylinderGeometry(rotorR, rotorR, 0.026, 26)
  );
  const rotorMesh = new THREE.Mesh(rotorGeo, rotorMat);
  rotorMesh.position.y = halfW * 0.06;
  faceGroup.add(rotorMesh);

  // 6. Stationary painted multi-piston brake caliper (steers with front wheels, does NOT spin!)
  const caliperShape = new THREE.Shape();
  const calInner = rotorR * 0.65;
  const calOuter = rotorR * 1.08;
  const calCenterAngle = isFront ? Math.PI - 0.18 : 0.22;
  const calSpan = 0.54;
  caliperShape.absarc(
    0,
    0,
    calOuter,
    calCenterAngle - calSpan,
    calCenterAngle + calSpan,
    false
  );
  caliperShape.absarc(
    0,
    0,
    calInner,
    calCenterAngle + calSpan,
    calCenterAngle - calSpan,
    true
  );
  caliperShape.closePath();

  const caliperGeo = trackGeo(
    tracker,
    new THREE.ExtrudeGeometry(caliperShape, {
      depth: 0.058,
      bevelEnabled: true,
      bevelThickness: 0.008,
      bevelSize: 0.007,
      bevelSegments: 2,
      curveSegments: 14,
    })
  );
  caliperGeo.translate(0, 0, -0.029);
  caliperGeo.rotateY(-Math.PI * 0.5);
  const caliperMesh = new THREE.Mesh(caliperGeo, caliperMat);
  caliperMesh.position.x = sideSign * halfW * 0.07;
  pivotGroup.add(caliperMesh);

  return { pivotGroup, spinGroup };
}

// ============================================================================
// EXTERIOR DETAILS, FRONT PROJECTOR HEADLIGHTS & REAR MASTERPIECE
// ============================================================================

interface CarDetailMaterials {
  body: THREE.Material;
  accent: THREE.Material;
  carbon: THREE.Material;
  glass: THREE.Material;
  headlightGlass: THREE.Material;
  darkTrim: THREE.Material;
  meshGrille: THREE.Material;
  chrome: THREE.Material;
  titanium: THREE.Material;
  exhaustInner: THREE.Material;
  headlightLed: THREE.Material;
  drlLed: THREE.Material;
  taillightMat: THREE.MeshStandardMaterial;
  chmslMat: THREE.MeshStandardMaterial;
  caliperAccent: THREE.Material;
  plateMat: THREE.Material;
}

interface ExteriorBuildOutputs {
  exhaustPositions: THREE.Vector3[];
  brakeHaloMeshes: THREE.Mesh[];
  brakeHaloMats: THREE.MeshBasicMaterial[];
}

function addExteriorAndRearMasterpiece(
  tracker: ResourceTracker,
  chassis: THREE.Group,
  spec: CarSpec,
  sculpt: BodySculptSpec,
  mats: CarDetailMaterials,
  isGhost: boolean,
  castShadow: boolean
): ExteriorBuildOutputs {
  const dim = spec.dimensions;
  const halfL = dim.length * 0.5;
  const halfW = dim.width * 0.5;
  const exhaustPositions: THREE.Vector3[] = [];
  const brakeHaloMeshes: THREE.Mesh[] = [];
  const brakeHaloMats: THREE.MeshBasicMaterial[] = [];

  const addBox = (
    w: number,
    h: number,
    d: number,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    rx = 0,
    ry = 0,
    rz = 0,
    shadow = false
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(trackGeo(tracker, new THREE.BoxGeometry(w, h, d)), mat);
    mesh.position.set(x, y, z);
    mesh.rotation.set(rx, ry, rz);
    mesh.castShadow = shadow && castShadow;
    mesh.receiveShadow = true;
    chassis.add(mesh);
    return mesh;
  };

  // --- 1. HOLLOW BACKSIDE DARK WHEEL-WELL LINERS (ZERO TIRE CLIPPING!) ---
  const linerMat = trackMat(
    tracker,
    new THREE.MeshStandardMaterial({
      color: '#0b0d12',
      roughness: 0.94,
      metalness: 0.05,
      side: THREE.BackSide,
    })
  );
  const frontLinerGeo = trackGeo(
    tracker,
    new THREE.CylinderGeometry(
      sculpt.frontArchR + 0.008,
      sculpt.frontArchR + 0.008,
      dim.wheelWidth + 0.14,
      24,
      1,
      true,
      0,
      Math.PI
    )
  );
  frontLinerGeo.rotateZ(Math.PI * 0.5);

  const rearLinerGeo = trackGeo(
    tracker,
    new THREE.CylinderGeometry(
      sculpt.rearArchR + 0.008,
      sculpt.rearArchR + 0.008,
      dim.wheelWidth + 0.11,
      24,
      1,
      true,
      0,
      Math.PI
    )
  );
  rearLinerGeo.rotateZ(Math.PI * 0.5);

  for (const sgn of [-1, 1]) {
    const fLiner = new THREE.Mesh(frontLinerGeo, linerMat);
    fLiner.position.set(sgn * (dim.frontTrack * 0.44), sculpt.archCY, dim.frontAxleZ);
    lockNoCastShadow(fLiner);
    chassis.add(fLiner);

    const rLiner = new THREE.Mesh(rearLinerGeo, linerMat);
    rLiner.position.set(sgn * (dim.rearTrack * 0.44), sculpt.archCY, dim.rearAxleZ);
    lockNoCastShadow(rLiner);
    chassis.add(rLiner);
  }

  // --- 2. CURVED FRONT CARBON SPLITTER, DIVE PLANES & HEX MESH GRILLE ---
  const splitterDepth = spec.id === 'magnum' ? 0.34 : spec.id === 'veloce' ? 0.31 : 0.26;
  const splitterHalfW = halfW * (spec.id === 'magnum' ? 0.94 : 0.89);

  // Curved plan-view front splitter blade matching nose curvature
  const splitterShape = new THREE.Shape();
  const sPts = 14;
  for (let i = 0; i <= sPts; i++) {
    const u = i / sPts;
    const x = lerp(-splitterHalfW, splitterHalfW, u);
    const zLead = getFrontSurfaceZ(x, dim, sculpt) + 0.048;
    if (i === 0) splitterShape.moveTo(x, zLead);
    else splitterShape.lineTo(x, zLead);
  }
  for (let i = sPts; i >= 0; i--) {
    const u = i / sPts;
    const x = lerp(-splitterHalfW * 0.92, splitterHalfW * 0.92, u);
    const zTrail = getFrontSurfaceZ(x, dim, sculpt) - splitterDepth;
    splitterShape.lineTo(x, zTrail);
  }
  splitterShape.closePath();

  const splitterGeo = trackGeo(
    tracker,
    new THREE.ExtrudeGeometry(splitterShape, {
      depth: 0.024,
      bevelEnabled: true,
      bevelThickness: 0.005,
      bevelSize: 0.006,
      bevelSegments: 2,
    })
  );
  // Rotate so shape (X, Y) maps to car (X, +Z), extrusion depth along +Y
  splitterGeo.rotateX(Math.PI * 0.5);
  const splitterMesh = new THREE.Mesh(splitterGeo, mats.carbon);
  splitterMesh.position.y = dim.groundClearance + 0.026;
  splitterMesh.castShadow = castShadow;
  splitterMesh.receiveShadow = true;
  chassis.add(splitterMesh);

  // Front splitter endplate winglets & corner aero dive planes (canards)
  for (const sgn of [-1, 1]) {
    const cornerZ = getFrontSurfaceZ(splitterHalfW * 0.96, dim, sculpt) - 0.09;
    addBox(
      0.022,
      0.082,
      splitterDepth * 0.82,
      mats.carbon,
      sgn * splitterHalfW,
      dim.groundClearance + 0.052,
      cornerZ,
      0,
      sgn * 0.14,
      0
    );
    // Front corner aerodynamic dive plane
    const canardW = spec.id === 'strada' ? 0.075 : 0.11;
    addBox(
      canardW,
      0.016,
      0.19,
      mats.carbon,
      sgn * (halfW * 0.87),
      dim.groundClearance + 0.19,
      cornerZ - 0.03,
      -0.16,
      sgn * 0.34,
      sgn * -0.18
    );
  }

  // Recessed front radiator grille mouth with procedural motorsport diamond mesh (tucked cleanly inside sculpted nose!)
  const grilleW = dim.width * (spec.id === 'magnum' ? 0.46 : 0.40);
  const grilleH = spec.id === 'veloce' ? 0.105 : 0.135;
  const grilleY = dim.groundClearance + 0.115;
  const grilleZ = halfL - 0.105;
  addBox(grilleW + 0.024, grilleH + 0.018, 0.036, mats.carbon, 0, grilleY, grilleZ - 0.004);
  addBox(grilleW, grilleH, 0.042, mats.meshGrille, 0, grilleY, grilleZ);
  // Crisp sculpted horizontal grille splitter bar
  addBox(
    grilleW * 0.94,
    0.016,
    0.024,
    spec.id === 'strada' ? mats.accent : mats.carbon,
    0,
    grilleY + 0.006,
    grilleZ + 0.018
  );

  // Outer brake-cooling bumper intakes tucked snugly inside curved plan-view nose
  for (const sgn of [-1, 1]) {
    const ix = dim.width * 0.295;
    const iz = getFrontSurfaceZ(ix, dim, sculpt) - 0.095;
    addBox(
      dim.width * 0.125,
      grilleH * 0.72,
      0.044,
      mats.meshGrille,
      sgn * ix,
      grilleY + 0.01,
      iz,
      0,
      sgn * 0.34,
      0
    );
  }

  // --- 3. FLUSH SCULPTED HEADLIGHT CLUSTERS, LED DRL BLADES & GLASS COVERS ---
  const hlX = dim.width * (spec.id === 'magnum' ? 0.335 : 0.315);
  const hlZBase = getFrontSurfaceZ(hlX, dim, sculpt) - 0.145;
  const hlYFlush = Math.min(
    sculpt.headlightY - 0.025,
    evalMonotoneSpline(sculpt.fenderCrestY, hlZBase) - 0.075
  );
  const projectorRingGeo = trackGeo(tracker, new THREE.TorusGeometry(0.019, 0.004, 8, 16));
  const projectorLensGeo = trackGeo(tracker, new THREE.CylinderGeometry(0.016, 0.016, 0.012, 14));
  projectorLensGeo.rotateX(Math.PI * 0.5);

  for (const sgn of [-1, 1]) {
    const hlGroup = new THREE.Group();
    hlGroup.position.set(sgn * hlX, hlYFlush, hlZBase);
    // Pitch smoothly parallel to nose slope so headlamps hug the fenders cleanly (zero pop-up boxes!)
    hlGroup.rotation.set(0.36, sgn * 0.36, sgn * -0.06);
    chassis.add(hlGroup);

    // Slim recessed dark headlamp pocket embedded cleanly in the nose slope
    const bucket = new THREE.Mesh(
      trackGeo(tracker, new THREE.BoxGeometry(0.25, spec.id === 'magnum' ? 0.056 : 0.064, 0.048)),
      mats.darkTrim
    );
    bucket.position.z = 0.0;
    hlGroup.add(bucket);

    // Twin metallic projector rings + bright LED emitter cores
    for (const px of [-0.054, 0.044]) {
      const ring = new THREE.Mesh(projectorRingGeo, mats.chrome);
      ring.position.set(sgn * px, 0.002, 0.024);
      hlGroup.add(ring);

      const core = new THREE.Mesh(projectorLensGeo, mats.headlightLed);
      core.position.set(sgn * px, 0.002, 0.021);
      hlGroup.add(core);
    }

    // Car-specific crisp glowing DRL LED light-blade signature
    if (spec.id === 'veloce') {
      const brow = new THREE.Mesh(
        trackGeo(tracker, new THREE.BoxGeometry(0.23, 0.011, 0.014)),
        mats.drlLed
      );
      brow.position.set(0, -0.022, 0.028);
      brow.rotation.z = sgn * -0.14;
      hlGroup.add(brow);

      const fang = new THREE.Mesh(
        trackGeo(tracker, new THREE.BoxGeometry(0.011, 0.044, 0.014)),
        mats.drlLed
      );
      fang.position.set(sgn * 0.105, 0.002, 0.027);
      hlGroup.add(fang);
    } else if (spec.id === 'strada') {
      const blade = new THREE.Mesh(
        trackGeo(tracker, new THREE.BoxGeometry(0.24, 0.012, 0.014)),
        mats.drlLed
      );
      blade.position.set(0, -0.021, 0.028);
      blade.rotation.z = sgn * 0.07;
      hlGroup.add(blade);
    } else {
      const brow = new THREE.Mesh(
        trackGeo(tracker, new THREE.BoxGeometry(0.245, 0.014, 0.016)),
        mats.drlLed
      );
      brow.position.set(0, 0.02, 0.028);
      brow.rotation.z = sgn * 0.09;
      hlGroup.add(brow);
    }

    // Ultra-slim flush polycarbonate glass cover
    const lensCover = new THREE.Mesh(
      trackGeo(tracker, new THREE.BoxGeometry(0.258, spec.id === 'magnum' ? 0.062 : 0.07, 0.01)),
      mats.headlightGlass
    );
    lensCover.position.set(0, 0, 0.032);
    lockNoCastShadow(lensCover);
    hlGroup.add(lensCover);
  }

  // --- 4. SIDE AERO SKIRTS, MIRRORS, DOOR HANDLES & CAR-SPECIFIC BODY DETAILS ---
  const skirtLen = dim.frontAxleZ - sculpt.frontArchR - (dim.rearAxleZ + sculpt.rearArchR) - 0.04;
  const skirtCenterZ = (dim.frontAxleZ + dim.rearAxleZ) * 0.5;
  for (const sgn of [-1, 1]) {
    addBox(
      0.09,
      0.04,
      skirtLen,
      mats.carbon,
      sgn * (halfW * 0.915),
      dim.groundClearance + 0.022,
      skirtCenterZ,
      0,
      0,
      0,
      true
    );
    // Subtle upturned rear side-skirt winglet ahead of rear tire
    addBox(
      0.024,
      0.11,
      0.22,
      mats.carbon,
      sgn * (halfW * 0.955),
      dim.groundClearance + 0.068,
      dim.rearAxleZ + sculpt.rearArchR + 0.12,
      -0.14,
      sgn * -0.08,
      0
    );

    if (spec.id === 'strada') {
      // Satin-silver GT rocker accent blade
      addBox(
        0.018,
        0.022,
        skirtLen * 0.92,
        mats.accent,
        sgn * (halfW * 0.955),
        dim.groundClearance + 0.04,
        skirtCenterZ
      );
    }

    // Flush recessed aerodynamic door handle
    const handleZ = sculpt.roofPeakZ - 0.12;
    const wShH = evalMonotoneSpline(sculpt.halfWShoulder, handleZ);
    const wMidH = evalMonotoneSpline(sculpt.halfWMid, handleZ);
    const coveH = evalMonotoneSpline(sculpt.coveDepth, handleZ);
    const handleX = lerp(wShH, wMidH, 0.65) - coveH * 0.15 + 0.002;
    const handleY = evalMonotoneSpline(sculpt.shoulderY, handleZ) - 0.05;
    addBox(0.024, 0.022, 0.13, mats.darkTrim, sgn * handleX, handleY, handleZ);

    // Sculpted aerodynamic wing mirror anchored firmly into the door shoulder
    const mirrorZ = sculpt.cabinFrontZ - 0.14;
    const mirrorBaseX = evalMonotoneSpline(sculpt.halfWShoulder, mirrorZ) - 0.06;
    const mirrorY = evalMonotoneSpline(sculpt.fenderCrestY, mirrorZ) + 0.04;
    addBox(
      0.13,
      0.028,
      0.06,
      mats.darkTrim,
      sgn * (mirrorBaseX + 0.045),
      mirrorY - 0.006,
      mirrorZ,
      0,
      sgn * 0.16,
      sgn * 0.24
    );
    const mirrorHousing = new THREE.Mesh(
      trackGeo(tracker, new THREE.SphereGeometry(0.058, 12, 10)),
      spec.id === 'strada' ? mats.accent : mats.carbon
    );
    mirrorHousing.scale.set(1.25, 0.56, 1.5);
    mirrorHousing.position.set(sgn * (mirrorBaseX + 0.105), mirrorY + 0.014, mirrorZ - 0.015);
    mirrorHousing.castShadow = castShadow;
    chassis.add(mirrorHousing);
  }

  // --- 5. CAR-SPECIFIC HOOD, SIDE INTAKE & ENGINE DECK SCULPTING ---
  if (spec.id === 'veloce') {
    // Sleek recessed carbon S-duct hood vent sitting flush with sloped front hood
    const sDuctZ = dim.frontAxleZ + 0.18;
    const sDuctY = evalMonotoneSpline(sculpt.centerTopY, sDuctZ) - 0.014;
    addBox(0.36, 0.014, 0.20, mats.darkTrim, 0, sDuctY, sDuctZ, 0.25, 0, 0);
    addBox(0.38, 0.01, 0.035, mats.carbon, 0, sDuctY + 0.012, sDuctZ - 0.095, 0.22, 0, 0);

    // Sculpted mid-engine carbon side air-intake scoops tucked cleanly inside the rear haunch cove
    for (const sgn of [-1, 1]) {
      const intakeZ = dim.rearAxleZ + 0.48;
      const intakeX = evalMonotoneSpline(sculpt.halfWMid, intakeZ) - 0.088;
      addBox(0.04, 0.20, 0.38, mats.meshGrille, sgn * intakeX, 0.56, intakeZ, 0, sgn * -0.14, 0);
      addBox(
        0.018,
        0.21,
        0.24,
        mats.carbon,
        sgn * (intakeX + 0.025),
        0.56,
        intakeZ - 0.04,
        0,
        sgn * -0.18,
        0,
        true
      );
    }

    // Slatted mid-engine showcase deck visible from chase cam!
    const deckZ = dim.rearAxleZ - 0.06;
    const deckY = evalMonotoneSpline(sculpt.centerTopY, deckZ) + 0.006;
    addBox(dim.width * 0.42, 0.022, 0.68, mats.darkTrim, 0, deckY - 0.006, deckZ, -0.05, 0, 0);
    // Twin anodized vermilion intake plenums & metallic cross-brace peeking under slats
    for (const sgn of [-1, 1]) {
      addBox(0.09, 0.024, 0.48, mats.caliperAccent, sgn * 0.125, deckY + 0.006, deckZ, -0.05, 0, 0);
    }
    addBox(0.32, 0.014, 0.026, mats.titanium, 0, deckY + 0.016, deckZ + 0.06, 0, 0.35, 0);
    addBox(0.32, 0.014, 0.026, mats.titanium, 0, deckY + 0.016, deckZ + 0.06, 0, -0.35, 0);
    // 5 sculpted carbon louver slats across the mid-engine showcase window
    for (let i = 0; i < 5; i++) {
      addBox(
        dim.width * 0.41,
        0.012,
        0.05,
        mats.carbon,
        0,
        deckY + 0.026 - i * 0.007,
        deckZ + 0.22 - i * 0.125,
        -0.18,
        0,
        0
      );
    }

    // Sculpted flying C-pillar buttresses flanking engine bay
    for (const sgn of [-1, 1]) {
      const bCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(sgn * (dim.width * 0.255), dim.height - 0.07, sculpt.roofRearZ - 0.02),
        new THREE.Vector3(sgn * (dim.width * 0.30), 0.99, dim.rearAxleZ + 0.05),
        new THREE.Vector3(sgn * (dim.width * 0.33), sculpt.deckRearY + 0.01, -halfL + 0.34),
      ]);
      const buttress = new THREE.Mesh(
        trackGeo(tracker, new THREE.TubeGeometry(bCurve, 12, 0.036, 8, false)),
        mats.body
      );
      buttress.castShadow = castShadow;
      chassis.add(buttress);
    }
  } else if (spec.id === 'strada') {
    // Strada S6: Satin-silver window beltline spear + sculpted front fender side vents
    for (const sgn of [-1, 1]) {
      const ventZ = dim.frontAxleZ - 0.56;
      const ventX =
        evalMonotoneSpline(sculpt.halfWMid, ventZ) -
        evalMonotoneSpline(sculpt.coveDepth, ventZ) * 0.52 +
        0.004;
      addBox(0.026, 0.15, 0.11, mats.darkTrim, sgn * ventX, dim.wheelRadius + 0.21, ventZ);
      addBox(0.032, 0.018, 0.15, mats.accent, sgn * (ventX + 0.005), dim.wheelRadius + 0.22, ventZ - 0.02);

      // Sleek curved satin-silver beltline molding along cabin glass base
      const trimCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(sgn * (sculpt.cabinBaseW * 0.44), dim.hoodHeight + 0.01, sculpt.cabinFrontZ - 0.08),
        new THREE.Vector3(sgn * (sculpt.cabinBaseW * 0.50), 0.855, sculpt.roofPeakZ),
        new THREE.Vector3(sgn * (sculpt.cabinBaseW * 0.42), 0.89, sculpt.roofRearZ - 0.25),
      ]);
      const trimMesh = new THREE.Mesh(
        trackGeo(tracker, new THREE.TubeGeometry(trimCurve, 12, 0.01, 6, false)),
        mats.accent
      );
      chassis.add(trimMesh);
    }
  } else {
    // Magnum V10: Matte carbon power-bulge hood panel + twin heat extractors + twin carbon roof stripes!
    const hoodStartZ = dim.hoodZ + 0.14;
    const hoodEndZ = halfL - 0.36;
    const hoodMidZ = (hoodStartZ + hoodEndZ) * 0.5;
    const hoodLen = hoodEndZ - hoodStartZ;
    const yStart = evalMonotoneSpline(sculpt.centerTopY, hoodStartZ);
    const yEnd = evalMonotoneSpline(sculpt.centerTopY, hoodEndZ);
    const hoodSlope = Math.atan2(yStart - yEnd, hoodLen);
    const hoodMidY = (yStart + yEnd) * 0.5 + 0.018;

    // Carbon power-dome hood skin
    addBox(dim.width * 0.34, 0.022, hoodLen * 0.9, mats.carbon, 0, hoodMidY + 0.01, hoodMidZ, hoodSlope, 0, 0, true);

    // Twin recessed louvered V10 heat extractors flanking center dome
    for (const sgn of [-1, 1]) {
      addBox(0.15, 0.018, 0.50, mats.meshGrille, sgn * 0.30, hoodMidY + 0.004, hoodMidZ + 0.08, hoodSlope, 0, 0);
      for (let v = 0; v < 4; v++) {
        addBox(
          0.14,
          0.01,
          0.048,
          mats.carbon,
          sgn * 0.30,
          hoodMidY + 0.022 - v * 0.014,
          hoodMidZ + 0.26 - v * 0.12,
          hoodSlope - 0.14,
          0,
          0
        );
      }
      // Front fender muscle extractor gills behind front wheel arches
      const gillZ = dim.frontAxleZ - 0.58;
      const gillX =
        evalMonotoneSpline(sculpt.halfWMid, gillZ) -
        evalMonotoneSpline(sculpt.coveDepth, gillZ) * 0.52 +
        0.004;
      addBox(0.028, 0.20, 0.15, mats.meshGrille, sgn * gillX, dim.wheelRadius + 0.25, gillZ);
      addBox(0.032, 0.18, 0.022, mats.carbon, sgn * (gillX + 0.005), dim.wheelRadius + 0.25, gillZ + 0.03);
      addBox(0.032, 0.18, 0.022, mats.carbon, sgn * (gillX + 0.005), dim.wheelRadius + 0.25, gillZ - 0.03);
    }
  }

  // ============================================================================
  // 6. REAR VIEW MASTERPIECE (VISIBLE 90% OF THE RACE!)
  // Strictly flush/proud on the outside of getRearSurfaceZ(x) — NEVER buried!
  // ============================================================================
  const haloTex = isGhost ? null : createBrakeHaloTexture(tracker);
  const addBrakeHalo = (x: number, y: number, z: number, w: number, h: number, rotY = 0) => {
    if (isGhost || !haloTex) return;
    const haloMat = trackMat(
      tracker,
      new THREE.MeshBasicMaterial({
        color: '#ff2428',
        map: haloTex,
        transparent: true,
        opacity: 0.09,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      })
    );
    const haloGeo = trackGeo(tracker, new THREE.PlaneGeometry(w, h));
    const halo = new THREE.Mesh(haloGeo, haloMat);
    halo.position.set(x, y, z);
    halo.rotation.y = rotY;
    lockNoCastShadow(halo);
    chassis.add(halo);
    brakeHaloMeshes.push(halo);
    brakeHaloMats.push(haloMat);
  };

  // Helper to place a rear LED segment strictly hugging the curved rear fascia
  const addCurvedRearSegment = (
    xCenter: number,
    segW: number,
    segH: number,
    segD: number,
    y: number,
    proudOffset: number,
    mat: THREE.Material
  ) => {
    const zSurf = getRearSurfaceZ(xCenter, dim, sculpt);
    // Tangent angle of rear plan curve z(x) = -halfL + tailSweep * (x / halfW)^2
    const dzdx = (2 * sculpt.tailSweep * xCenter) / (halfW * halfW);
    const yaw = -Math.atan(dzdx);
    addBox(segW, segH, segD, mat, xCenter, y, zSurf - proudOffset, 0, yaw, 0);
  };

  // Recessed dark rear fascia housing panel stretching across rear between sculpted haunches
  const fasciaSpan = dim.width * 0.80;
  const fasciaSegs = 5;
  for (let i = 0; i < fasciaSegs; i++) {
    const u = (i + 0.5) / fasciaSegs;
    const x = lerp(-fasciaSpan * 0.5, fasciaSpan * 0.5, u);
    const segW = (fasciaSpan / fasciaSegs) * 1.06;
    const fasciaMat = spec.id === 'veloce' && i >= 1 && i <= 3 ? mats.meshGrille : mats.darkTrim;
    addCurvedRearSegment(
      x,
      segW,
      spec.id === 'veloce' ? 0.18 : 0.145,
      0.036,
      sculpt.taillightY - (spec.id === 'veloce' ? 0.015 : 0),
      -0.008, // cleanly seated inside the recessed Kammback surround rim!
      fasciaMat
    );
  }

  // Car-specific unmistakable 3D glowing multi-element LED taillight signatures!
  if (spec.id === 'veloce') {
    // VELOCE R4: Twin razor LED blades + outer corner aero fangs + glowing center mesh accent!
    for (const sgn of [-1, 1]) {
      const xOuter = sgn * dim.width * 0.275;
      const xTip = sgn * dim.width * 0.375;
      // Upper razor LED blade
      addCurvedRearSegment(xOuter, dim.width * 0.26, 0.024, 0.032, sculpt.taillightY + 0.034, 0.016, mats.taillightMat);
      // Lower tighter LED blade
      addCurvedRearSegment(sgn * dim.width * 0.265, dim.width * 0.23, 0.018, 0.032, sculpt.taillightY - 0.022, 0.016, mats.taillightMat);
      // Outer vertical LED connector fang
      addCurvedRearSegment(xTip, 0.022, 0.072, 0.034, sculpt.taillightY + 0.006, 0.016, mats.taillightMat);

      const zHalo = getRearSurfaceZ(xOuter, dim, sculpt) - 0.042;
      addBrakeHalo(xOuter, sculpt.taillightY + 0.006, zHalo, 0.68, 0.34, sgn * -0.14);
    }
    // F1-style center triangular/vertical LED rain & brake light inside rear diffuser!
    addBox(
      0.042,
      0.072,
      0.032,
      mats.chmslMat,
      0,
      dim.groundClearance + 0.13,
      -halfL - 0.012
    );
    addBrakeHalo(0, dim.groundClearance + 0.13, -halfL - 0.042, 0.24, 0.24);
  } else if (spec.id === 'strada') {
    // STRADA S6: Sweeping curved full-width continuous 3D LED lightbar + twin outer LED chevrons!
    const barSegs = 7;
    const barSpan = dim.width * 0.78;
    for (let i = 0; i < barSegs; i++) {
      const x = lerp(-barSpan * 0.45, barSpan * 0.45, i / (barSegs - 1));
      addCurvedRearSegment(x, barSpan / barSegs + 0.018, 0.030, 0.032, sculpt.taillightY, 0.016, mats.taillightMat);
    }
    // Twin sharp outer LED chevron clusters
    for (const sgn of [-1, 1]) {
      const cx = sgn * dim.width * 0.315;
      addCurvedRearSegment(cx, dim.width * 0.15, 0.056, 0.036, sculpt.taillightY + 0.004, 0.018, mats.taillightMat);
      addCurvedRearSegment(sgn * dim.width * 0.35, 0.09, 0.02, 0.034, sculpt.taillightY - 0.038, 0.016, mats.taillightMat);

      const zHalo = getRearSurfaceZ(cx, dim, sculpt) - 0.044;
      addBrakeHalo(cx, sculpt.taillightY, zHalo, 0.66, 0.32, sgn * -0.16);
    }
    // Central lightbar glow halo
    addBrakeHalo(0, sculpt.taillightY, -halfL - 0.042, 0.92, 0.22);
  } else {
    // MAGNUM V10: Wide menacing twin-C muscle LED pods + bold crimson bridge!
    for (const sgn of [-1, 1]) {
      const px = sgn * dim.width * 0.285;
      // Top & bottom glowing C-bars
      addCurvedRearSegment(px, dim.width * 0.26, 0.024, 0.036, sculpt.taillightY + 0.034, 0.018, mats.taillightMat);
      addCurvedRearSegment(px, dim.width * 0.26, 0.024, 0.036, sculpt.taillightY - 0.034, 0.018, mats.taillightMat);
      // Outer C vertical cap & inner glowing core bar
      addCurvedRearSegment(sgn * dim.width * 0.395, 0.028, 0.092, 0.038, sculpt.taillightY, 0.018, mats.taillightMat);
      addCurvedRearSegment(px - sgn * 0.03, dim.width * 0.16, 0.024, 0.032, sculpt.taillightY, 0.014, mats.taillightMat);

      const zHalo = getRearSurfaceZ(px, dim, sculpt) - 0.046;
      addBrakeHalo(px, sculpt.taillightY, zHalo, 0.78, 0.38, sgn * -0.12);
    }
    // Thin center crimson accent bridge
    addCurvedRearSegment(0, dim.width * 0.24, 0.016, 0.030, sculpt.taillightY, 0.014, mats.taillightMat);
  }

  // Center high-mounted 3rd LED brake strip (CHMSL) on rear deck lip
  addBox(0.36, 0.018, 0.028, mats.chmslMat, 0, sculpt.deckRearY - 0.015, -halfL + 0.025);

  // Illuminated procedural rear license plate (VR-04 / ST-06 / MG-10) in sculpted bumper recess!
  const plateY =
    spec.id === 'veloce'
      ? dim.groundClearance + 0.33
      : spec.id === 'strada'
        ? dim.groundClearance + 0.36
        : dim.groundClearance + 0.37;
  const plateZ = -halfL - 0.008;
  // Dark bumper recess surround bezel
  addBox(0.46, 0.135, 0.026, mats.darkTrim, 0, plateY, plateZ + 0.014);
  // Illuminated plate face oriented facing -Z (rearward!)
  const platePlaneGeo = trackGeo(tracker, new THREE.PlaneGeometry(0.42, 0.115));
  platePlaneGeo.rotateY(Math.PI); // face -Z toward chase camera!
  const plateMesh = new THREE.Mesh(platePlaneGeo, mats.plateMat);
  plateMesh.position.set(0, plateY, plateZ - 0.002);
  lockNoCastShadow(plateMesh);
  chassis.add(plateMesh);

  // --- 7. SCULPTED CARBON REAR DIFFUSER, TALL STRAKE FINS & EXHAUST TIPS ---
  const diffW = dim.width * (spec.id === 'magnum' ? 0.82 : 0.76);
  const diffH = spec.id === 'magnum' ? 0.23 : 0.20;
  const diffY = dim.groundClearance + diffH * 0.5;
  addBox(diffW, diffH, 0.24, mats.carbon, 0, diffY, -halfL + 0.135, 0.14, 0, 0, true);

  // Vertical aerodynamic diffuser strake fins
  const finOffsets =
    spec.id === 'magnum'
      ? [-0.56, -0.28, 0, 0.28, 0.56]
      : [-0.46, -0.21, 0.21, 0.46];
  for (const fx of finOffsets) {
    const fz = getRearSurfaceZ(fx, dim, sculpt) + 0.065;
    addBox(
      0.022,
      diffH * 0.96,
      0.28,
      mats.carbon,
      fx,
      diffY - 0.012,
      fz,
      0.16,
      0,
      0
    );
  }

  // Sculpted metallic exhaust tips (exact local coords pushed into rig.exhaustPositions!)
  const addExhaustPipe = (
    x: number,
    y: number,
    z: number,
    radius: number,
    pipeMat: THREE.Material,
    yaw = 0
  ) => {
    const pipeGroup = new THREE.Group();
    pipeGroup.position.set(x, y, z);
    pipeGroup.rotation.y = yaw;
    chassis.add(pipeGroup);

    const outerGeo = trackGeo(
      tracker,
      new THREE.CylinderGeometry(radius, radius * 1.05, 0.16, 18)
    );
    outerGeo.rotateX(Math.PI * 0.5);
    const outer = new THREE.Mesh(outerGeo, pipeMat);
    outer.position.z = 0.04;
    pipeGroup.add(outer);

    // Rolled bright lip ring at exhaust tip exit
    const tipRingGeo = trackGeo(tracker, new THREE.TorusGeometry(radius * 0.92, radius * 0.13, 8, 18));
    const tipRing = new THREE.Mesh(tipRingGeo, pipeMat);
    tipRing.position.z = -0.036;
    pipeGroup.add(tipRing);

    const innerGeo = trackGeo(
      tracker,
      new THREE.CylinderGeometry(radius * 0.78, radius * 0.78, 0.08, 16)
    );
    innerGeo.rotateX(Math.PI * 0.5);
    const inner = new THREE.Mesh(innerGeo, mats.exhaustInner);
    inner.position.z = -0.008;
    pipeGroup.add(inner);

    exhaustPositions.push(new THREE.Vector3(x, y, z - 0.045));
  };

  if (spec.id === 'veloce') {
    // Veloce R4: Twin high-mount center titanium track exhausts!
    const ey = sculpt.taillightY - 0.045;
    const ez = -halfL - 0.012;
    // Carbon surround bezel around center titanium pipes
    addBox(0.36, 0.12, 0.04, mats.carbon, 0, ey, ez + 0.022);
    addExhaustPipe(-0.095, ey, ez, 0.046, mats.titanium);
    addExhaustPipe(0.095, ey, ez, 0.046, mats.titanium);
  } else if (spec.id === 'strada') {
    // Strada S6: Dual wide machined-chrome GT exhausts left & right
    const ey = dim.groundClearance + 0.145;
    const ex = dim.width * 0.275;
    for (const sgn of [-1, 1]) {
      const ez = getRearSurfaceZ(ex, dim, sculpt) - 0.008;
      addExhaustPipe(sgn * ex, ey, ez, 0.052, mats.chrome, sgn * -0.06);
    }
  } else {
    // Magnum V10: Menacing quad angled exhausts (2 left, 2 right)
    const ey = dim.groundClearance + 0.16;
    for (const sgn of [-1, 1]) {
      const ex1 = dim.width * 0.25;
      const ex2 = dim.width * 0.335;
      addExhaustPipe(
        sgn * ex1,
        ey,
        getRearSurfaceZ(ex1, dim, sculpt) - 0.012,
        0.048,
        mats.chrome,
        sgn * -0.08
      );
      addExhaustPipe(
        sgn * ex2,
        ey,
        getRearSurfaceZ(ex2, dim, sculpt) - 0.006,
        0.048,
        mats.chrome,
        sgn * -0.14
      );
    }
  }

  // --- 8. CAR-SPECIFIC CURVED 3D WING / SCULPTED DUCKTAIL SPOILER ---
  if (spec.id === 'veloce') {
    // VELOCE R4: High-mounted arched carbon swan-neck GT track wing!
    const wingSpan = dim.width * 0.93;
    const wingY = dim.height * 0.93;
    const wingZ = -halfL + 0.15;

    const wingGeo = buildCurvedAirfoilWing(tracker, wingSpan, 0.29, 0.036, 0.028, 0.055, -0.08);
    const wingBlade = new THREE.Mesh(wingGeo, mats.carbon);
    wingBlade.position.set(0, wingY, wingZ);
    wingBlade.castShadow = castShadow;
    wingBlade.receiveShadow = true;
    chassis.add(wingBlade);

    // Sleek curved swan-neck uprights hooking over the top of the airfoil
    const pylonShape = new THREE.Shape();
    const pylonH = wingY - sculpt.deckRearY + 0.06;
    pylonShape.moveTo(0.14, 0);
    pylonShape.lineTo(0.05, 0);
    pylonShape.quadraticCurveTo(-0.08, pylonH * 0.56, -0.02, pylonH);
    pylonShape.lineTo(0.08, pylonH - 0.01);
    pylonShape.lineTo(0.06, pylonH - 0.042);
    pylonShape.quadraticCurveTo(0.03, pylonH * 0.45, 0.14, 0);
    const pylonGeo = trackGeo(
      tracker,
      new THREE.ExtrudeGeometry(pylonShape, {
        depth: 0.022,
        bevelEnabled: true,
        bevelThickness: 0.003,
        bevelSize: 0.003,
        bevelSegments: 1,
        curveSegments: 14,
      })
    );
    pylonGeo.translate(0, 0, -0.011);
    pylonGeo.rotateY(-Math.PI * 0.5);

    for (const sgn of [-1, 1]) {
      const pylon = new THREE.Mesh(pylonGeo, mats.carbon);
      pylon.position.set(sgn * 0.36, sculpt.deckRearY - 0.02, wingZ);
      pylon.castShadow = castShadow;
      chassis.add(pylon);

      // Multi-plane notched carbon endplates with vermilion accent stripe
      addBox(
        0.018,
        0.165,
        0.37,
        mats.carbon,
        sgn * (wingSpan * 0.5 + 0.01),
        wingY - 0.014,
        wingZ - 0.055,
        0.08,
        0,
        0,
        true
      );
      addBox(
        0.022,
        0.024,
        0.33,
        mats.body,
        sgn * (wingSpan * 0.5 + 0.013),
        wingY - 0.058,
        wingZ - 0.055,
        0.08,
        0,
        0
      );
    }
  } else if (spec.id === 'strada') {
    // STRADA S6: Curved sculpted integrated GT ducktail spoiler with satin-silver gurney edge!
    const duckSpan = dim.width * 0.80;
    const duckGeo = buildCurvedAirfoilWing(tracker, duckSpan, 0.24, 0.042, 0.022, 0.068, -0.34);
    const duckMesh = new THREE.Mesh(duckGeo, mats.body);
    duckMesh.position.set(0, sculpt.deckRearY + 0.018, -halfL + 0.12);
    duckMesh.castShadow = castShadow;
    duckMesh.receiveShadow = true;
    chassis.add(duckMesh);

    // Refined curved satin-silver gurney trailing edge
    const gurneyGeo = buildCurvedAirfoilWing(tracker, duckSpan * 0.94, 0.032, 0.012, 0.02, 0.065, -0.36);
    const gurneyMesh = new THREE.Mesh(gurneyGeo, mats.accent);
    gurneyMesh.position.set(0, sculpt.deckRearY + 0.062, -halfL + 0.028);
    chassis.add(gurneyMesh);
  } else {
    // MAGNUM V10: Ultra-wide low aggressive curved carbon GT pedestal wing!
    const wingSpan = dim.width * 0.97;
    const wingY = dim.height * 0.855;
    const wingZ = -halfL + 0.17;

    const wingGeo = buildCurvedAirfoilWing(tracker, wingSpan, 0.33, 0.044, 0.024, 0.05, -0.07);
    const wingBlade = new THREE.Mesh(wingGeo, mats.carbon);
    wingBlade.position.set(0, wingY, wingZ);
    wingBlade.castShadow = castShadow;
    wingBlade.receiveShadow = true;
    chassis.add(wingBlade);

    const pedestalH = wingY - sculpt.deckRearY + 0.035;
    for (const sgn of [-1, 1]) {
      addBox(
        0.038,
        pedestalH,
        0.24,
        mats.carbon,
        sgn * 0.56,
        sculpt.deckRearY + pedestalH * 0.45,
        wingZ + 0.01,
        -0.14,
        0,
        sgn * -0.11,
        true
      );
      addBox(
        0.024,
        0.195,
        0.42,
        mats.carbon,
        sgn * (wingSpan * 0.5 + 0.012),
        wingY - 0.014,
        wingZ - 0.05,
        0.06,
        0,
        0,
        true
      );
      addBox(
        0.028,
        0.030,
        0.38,
        mats.body,
        sgn * (wingSpan * 0.5 + 0.015),
        wingY + 0.045,
        wingZ - 0.05,
        0.06,
        0,
        0
      );
    }
  }

  return { exhaustPositions, brakeHaloMeshes, brakeHaloMats };
}

// ============================================================================
// PUBLIC BUILDER API (100% COMPATIBLE WITH CarRig / BuildCarOptions)
// ============================================================================

export function buildCarRig(spec: CarSpec, options: BuildCarOptions = {}): CarRig {
  const tracker: ResourceTracker = {
    geometries: [],
    materials: [],
    textures: [],
  };

  const isGhost = options.isGhost === true;
  const castShadow = !isGhost && (options.castShadow ?? true);
  const enableSpotlights = !isGhost && (options.enableHeadlightSpotlights ?? false);

  const primaryHex = options.primaryColorOverride ?? spec.primaryColor;
  const accentHex = options.accentColorOverride ?? spec.accentColor;
  const dim = spec.dimensions;
  const sculpt = getBodySculptSpec(spec.id, dim);
  const halfL = dim.length * 0.5;

  const root = new THREE.Group();
  root.name = `CarRig_${spec.id}`;

  const chassis = new THREE.Group();
  chassis.name = 'Chassis';
  root.add(chassis);

  // --- MATERIALS ---
  let bodyMat: THREE.Material;
  let accentMat: THREE.Material;
  let carbonMat: THREE.Material;
  let glassMat: THREE.Material;
  let headlightGlassMat: THREE.Material;
  let darkTrimMat: THREE.Material;
  let meshGrilleMat: THREE.Material;
  let chromeMat: THREE.Material;
  let titaniumMat: THREE.Material;
  let exhaustInnerMat: THREE.Material;
  let tireMat: THREE.Material;
  let rimMat: THREE.Material;
  let lipMat: THREE.Material;
  let rotorMat: THREE.Material;
  let caliperMat: THREE.Material;
  let plateMat: THREE.Material;
  let headlightLedMat: THREE.MeshStandardMaterial;
  let drlLedMat: THREE.MeshStandardMaterial;
  let taillightMat: THREE.MeshStandardMaterial;
  let chmslMat: THREE.MeshStandardMaterial;

  if (isGhost) {
    const ghostBody = trackMat(
      tracker,
      new THREE.MeshPhysicalMaterial({
        color: '#46ecff',
        emissive: '#109ec9',
        emissiveIntensity: 0.72,
        roughness: 0.16,
        metalness: 0.25,
        transparent: true,
        opacity: 0.34,
        depthWrite: false,
      })
    );
    const ghostDetail = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#88f4ff',
        emissive: '#1cbde8',
        emissiveIntensity: 0.55,
        roughness: 0.24,
        metalness: 0.3,
        transparent: true,
        opacity: 0.44,
        depthWrite: false,
      })
    );
    const ghostGlass = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#196f8f',
        emissive: '#0e6a8a',
        emissiveIntensity: 0.45,
        roughness: 0.12,
        metalness: 0.4,
        transparent: true,
        opacity: 0.26,
        depthWrite: false,
      })
    );
    const ghostLed = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#c8fbff',
        emissive: '#5ceeff',
        emissiveIntensity: 1.4,
        transparent: true,
        opacity: 0.65,
        depthWrite: false,
      })
    );

    bodyMat = ghostBody;
    accentMat = ghostDetail;
    carbonMat = ghostDetail;
    glassMat = ghostGlass;
    headlightGlassMat = ghostGlass;
    darkTrimMat = ghostGlass;
    meshGrilleMat = ghostGlass;
    chromeMat = ghostDetail;
    titaniumMat = ghostDetail;
    exhaustInnerMat = ghostGlass;
    tireMat = ghostGlass;
    rimMat = ghostDetail;
    lipMat = ghostLed;
    rotorMat = ghostGlass;
    caliperMat = ghostLed;
    plateMat = ghostDetail;
    headlightLedMat = ghostLed;
    drlLedMat = ghostLed;
    taillightMat = ghostLed;
    chmslMat = ghostLed;
  } else {
    const carbonTex = createCarbonTexture(tracker);
    const meshTex = createMeshGrilleTexture(tracker);
    const tireTex = createTireTexture(tracker);
    const rotorTex = createBrakeRotorTexture(tracker);
    const plateTex = createLicensePlateTexture(tracker, sculpt.plateText, primaryHex);

    // High-gloss metallic automotive paint (fast MeshStandardMaterial with crisp HDR PMREM sheen!)
    bodyMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: primaryHex,
        metalness: 0.62,
        roughness: 0.15,
        envMapIntensity: 2.0,
      })
    );

    const isDarkAccent = new THREE.Color(accentHex).getHSL({ h: 0, s: 0, l: 0 }).l < 0.3;
    accentMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: accentHex,
        map: isDarkAccent ? carbonTex : null,
        metalness: isDarkAccent ? 0.36 : 0.78,
        roughness: isDarkAccent ? 0.28 : 0.18,
        envMapIntensity: 1.6,
      })
    );

    carbonMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#232833',
        map: carbonTex,
        metalness: 0.38,
        roughness: 0.28,
        envMapIntensity: 1.5,
      })
    );

    // Deep smoked reflective teardrop greenhouse glass (fast MeshStandardMaterial!)
    glassMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#070c14',
        metalness: 0.25,
        roughness: 0.06,
        envMapIntensity: 2.2,
        transparent: true,
        opacity: 0.78,
      })
    );

    headlightGlassMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#d8eaff',
        metalness: 0.15,
        roughness: 0.06,
        envMapIntensity: 2.0,
        transparent: true,
        opacity: 0.26,
        depthWrite: false,
      })
    );

    darkTrimMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#11141b',
        metalness: 0.24,
        roughness: 0.68,
        side: THREE.DoubleSide,
      })
    );

    meshGrilleMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#202530',
        map: meshTex,
        metalness: 0.55,
        roughness: 0.45,
      })
    );

    chromeMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#dce4ef',
        metalness: 0.95,
        roughness: 0.14,
        envMapIntensity: 1.75,
      })
    );

    titaniumMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#b8a99a',
        metalness: 0.92,
        roughness: 0.20,
        envMapIntensity: 1.7,
      })
    );

    exhaustInnerMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#090a0e',
        emissive: '#281008',
        emissiveIntensity: 0.3,
        metalness: 0.4,
        roughness: 0.88,
      })
    );

    tireMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#c8cdd6',
        map: tireTex,
        metalness: 0.06,
        roughness: 0.84,
      })
    );

    rimMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: spec.wheelColor,
        metalness: 0.88,
        roughness: spec.id === 'magnum' ? 0.26 : 0.20,
        envMapIntensity: 1.65,
      })
    );

    lipMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: spec.id === 'magnum' ? '#d4dce8' : spec.id === 'strada' ? '#e2e8f2' : '#e0c082',
        metalness: 0.94,
        roughness: 0.14,
        envMapIntensity: 1.8,
      })
    );

    rotorMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#cfd6e0',
        map: rotorTex,
        metalness: 0.88,
        roughness: 0.28,
      })
    );

    caliperMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: spec.caliperColor,
        metalness: 0.44,
        roughness: 0.24,
      })
    );

    plateMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        map: plateTex,
        emissive: '#dce6f5',
        emissiveMap: plateTex,
        emissiveIntensity: 0.42,
        roughness: 0.32,
        metalness: 0.12,
      })
    );

    headlightLedMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#f4f9ff',
        emissive: '#e8f4ff',
        emissiveIntensity: 0.85,
        roughness: 0.1,
        metalness: 0.1,
      })
    );

    drlLedMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        emissive: '#daf0ff',
        emissiveIntensity: 1.35,
        roughness: 0.08,
        metalness: 0.1,
      })
    );

    taillightMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#8a0a12',
        emissive: '#f0121e',
        emissiveIntensity: 1.2,
        roughness: 0.14,
        metalness: 0.15,
      })
    );

    chmslMat = trackMat(
      tracker,
      new THREE.MeshStandardMaterial({
        color: '#52080d',
        emissive: '#ff1d20',
        emissiveIntensity: 0.15,
        roughness: 0.18,
        metalness: 0.1,
      })
    );
  }

  // --- 0. SOFT RADIAL GROUND CONTACT AO SHADOW QUAD DIRECTLY INSIDE rig.root AT y = 0.018 ---
  if (!isGhost) {
    const aoTex = createGroundAOTexture(tracker);
    const aoGeo = trackGeo(
      tracker,
      new THREE.PlaneGeometry(dim.width * 1.24, dim.length * 1.12)
    );
    aoGeo.rotateX(-Math.PI * 0.5);
    const aoMat = trackMat(
      tracker,
      new THREE.MeshBasicMaterial({
        map: aoTex,
        transparent: true,
        opacity: 0.86,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      })
    );
    const aoMesh = new THREE.Mesh(aoGeo, aoMat);
    aoMesh.position.y = 0.018;
    aoMesh.receiveShadow = false;
    aoMesh.renderOrder = 1;
    lockNoCastShadow(aoMesh);
    root.add(aoMesh);
  }

  // --- 1. TRUE 3D MULTI-STATION LOFTED AUTOMOTIVE BODY SHELL ---
  const mainBodyGeo = buildLoftedShell(tracker, dim, sculpt);
  const mainBodyMesh = new THREE.Mesh(mainBodyGeo, bodyMat);
  mainBodyMesh.castShadow = castShadow;
  mainBodyMesh.receiveShadow = true;
  chassis.add(mainBodyMesh);

  // --- 2. SCULPTED FLARED WHEEL-ARCH LIP MOLDINGS ---
  const frontLipFlare = spec.id === 'magnum' ? 0.044 : 0.032;
  const rearLipFlare = spec.id === 'magnum' ? 0.056 : 0.040;
  for (const sgn of [-1, 1]) {
    const fLip = new THREE.Mesh(
      buildSculptedArchLip(
        tracker,
        sculpt.frontArchR,
        sculpt.archCY,
        dim.frontAxleZ,
        sculpt,
        sgn,
        frontLipFlare
      ),
      bodyMat
    );
    fLip.castShadow = castShadow;
    fLip.receiveShadow = true;
    chassis.add(fLip);

    const rLip = new THREE.Mesh(
      buildSculptedArchLip(
        tracker,
        sculpt.rearArchR,
        sculpt.archCY,
        dim.rearAxleZ,
        sculpt,
        sgn,
        rearLipFlare
      ),
      bodyMat
    );
    rLip.castShadow = castShadow;
    rLip.receiveShadow = true;
    chassis.add(rLip);
  }

  // --- 3. SMOOTH LOFTED TEARDROP GREENHOUSE CANOPY + VISIBLE COCKPIT INTERIOR ---
  if (!isGhost) {
    buildCockpitInterior(
      tracker,
      chassis,
      dim,
      sculpt,
      darkTrimMat,
      caliperMat,
      titaniumMat
    );
  }

  const { glassGeo, roofCapGeo } = buildGreenhouseLoft(tracker, dim, sculpt);
  const greenhouseMesh = new THREE.Mesh(glassGeo, glassMat);
  greenhouseMesh.castShadow = castShadow;
  greenhouseMesh.receiveShadow = true;
  chassis.add(greenhouseMesh);

  const roofMat = spec.id === 'veloce' ? carbonMat : bodyMat;
  const roofCapMesh = new THREE.Mesh(roofCapGeo, roofMat);
  roofCapMesh.castShadow = castShadow;
  roofCapMesh.receiveShadow = true;
  chassis.add(roofCapMesh);

  // --- 4. CAR-SPECIFIC EXTERIOR AERO, PROJECTOR HEADLIGHTS & REAR MASTERPIECE ---
  const { exhaustPositions, brakeHaloMeshes, brakeHaloMats } = addExteriorAndRearMasterpiece(
    tracker,
    chassis,
    spec,
    sculpt,
    {
      body: bodyMat,
      accent: accentMat,
      carbon: carbonMat,
      glass: glassMat,
      headlightGlass: headlightGlassMat,
      darkTrim: darkTrimMat,
      meshGrille: meshGrilleMat,
      chrome: chromeMat,
      titanium: titaniumMat,
      exhaustInner: exhaustInnerMat,
      headlightLed: headlightLedMat,
      drlLed: drlLedMat,
      taillightMat,
      chmslMat,
      caliperAccent: caliperMat,
      plateMat,
    },
    isGhost,
    castShadow
  );

  // --- 5. FOUR CONCAVE MULTI-SPOKE WHEELS WITH DRILLED DISCS & PAINTED CALIPERS ---
  const wheelMeshes: THREE.Object3D[] = [];

  const flUnit = createWheelUnit(
    tracker,
    spec,
    true,
    true,
    tireMat,
    rimMat,
    lipMat,
    rotorMat,
    caliperMat,
    darkTrimMat,
    castShadow
  );
  flUnit.pivotGroup.position.set(dim.frontTrack * 0.5, dim.wheelRadius, dim.frontAxleZ);
  root.add(flUnit.pivotGroup);
  wheelMeshes.push(flUnit.spinGroup);

  const frUnit = createWheelUnit(
    tracker,
    spec,
    false,
    true,
    tireMat,
    rimMat,
    lipMat,
    rotorMat,
    caliperMat,
    darkTrimMat,
    castShadow
  );
  frUnit.pivotGroup.position.set(-dim.frontTrack * 0.5, dim.wheelRadius, dim.frontAxleZ);
  root.add(frUnit.pivotGroup);
  wheelMeshes.push(frUnit.spinGroup);

  const rlUnit = createWheelUnit(
    tracker,
    spec,
    true,
    false,
    tireMat,
    rimMat,
    lipMat,
    rotorMat,
    caliperMat,
    darkTrimMat,
    castShadow
  );
  rlUnit.pivotGroup.position.set(dim.rearTrack * 0.5, dim.wheelRadius, dim.rearAxleZ);
  root.add(rlUnit.pivotGroup);
  wheelMeshes.push(rlUnit.spinGroup);

  const rrUnit = createWheelUnit(
    tracker,
    spec,
    false,
    false,
    tireMat,
    rimMat,
    lipMat,
    rotorMat,
    caliperMat,
    darkTrimMat,
    castShadow
  );
  rrUnit.pivotGroup.position.set(-dim.rearTrack * 0.5, dim.wheelRadius, dim.rearAxleZ);
  root.add(rrUnit.pivotGroup);
  wheelMeshes.push(rrUnit.spinGroup);

  const wheelContactOffsets = [
    new THREE.Vector3(dim.frontTrack * 0.5, 0, dim.frontAxleZ),
    new THREE.Vector3(-dim.frontTrack * 0.5, 0, dim.frontAxleZ),
    new THREE.Vector3(dim.rearTrack * 0.5, 0, dim.rearAxleZ),
    new THREE.Vector3(-dim.rearTrack * 0.5, 0, dim.rearAxleZ),
  ];

  // --- 6. BRIGHT NIGHT/DUSK HEADLIGHT SPOTLIGHTS & VOLUMETRIC BEAMS ---
  const headlightSpots: THREE.SpotLight[] = [];
  const headlightBeams: THREE.Mesh[] = [];
  const beamMaterials: THREE.MeshBasicMaterial[] = [];
  const baseSpotIntensity = 92;

  if (!isGhost) {
    const beamTex = createBeamGradientTexture(tracker);
    const beamLen = 12.2;
    const beamGeo = trackGeo(
      tracker,
      new THREE.ConeGeometry(1.85, beamLen, 22, 1, true)
    );
    beamGeo.translate(0, -beamLen * 0.5, 0);
    beamGeo.rotateX(-Math.PI * 0.5);

    const hlX = dim.width * (spec.id === 'magnum' ? 0.345 : 0.325);
    const hlZ = getFrontSurfaceZ(hlX, dim, sculpt) - 0.03;

    for (const sgn of [-1, 1]) {
      const beamMat = trackMat(
        tracker,
        new THREE.MeshBasicMaterial({
          color: '#dceeff',
          map: beamTex,
          transparent: true,
          opacity: 0.0,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
        })
      );
      beamMaterials.push(beamMat);

      const beamMesh = new THREE.Mesh(beamGeo, beamMat);
      beamMesh.position.set(sgn * hlX, sculpt.headlightY, hlZ);
      beamMesh.rotation.set(0.065, sgn * 0.03, 0);
      beamMesh.visible = false;
      beamMesh.receiveShadow = false;
      lockNoCastShadow(beamMesh);
      chassis.add(beamMesh);
      headlightBeams.push(beamMesh);

      if (enableSpotlights) {
        const spot = new THREE.SpotLight('#eef6ff', 0, 120, 0.62, 0.62, 1.15);
        spot.position.set(sgn * hlX, sculpt.headlightY + 0.05, hlZ + 0.04);
        spot.target.position.set(sgn * hlX * 0.65, -0.55, halfL + 34);
        spot.visible = false;
        spot.castShadow = false;
        chassis.add(spot);
        chassis.add(spot.target);
        headlightSpots.push(spot);
      }
    }
  }

  const brakeLights: THREE.MeshStandardMaterial[] = isGhost
    ? []
    : [taillightMat, chmslMat];

  // --- DYNAMIC CONTROL METHODS ---
  const setBrakeIntensity = (intensity: number): void => {
    if (isGhost) return;
    const t = clamp(intensity, 0, 1);
    taillightMat.emissiveIntensity = 1.2 + t * 6.0;
    taillightMat.emissive.setRGB(0.95 + t * 0.05, 0.05 + t * 0.10, 0.08 - t * 0.05);
    chmslMat.emissiveIntensity = 0.15 + t * 6.2;

    // Dramatic additive crimson brake-light halo bloom when braking (t > 0.15)!
    const flare = smoothstep(0.15, 1.0, t);
    const haloOpacity = 0.09 + flare * 0.78;
    const haloScale = 1.0 + flare * 0.34;
    for (let i = 0; i < brakeHaloMats.length; i++) {
      brakeHaloMats[i].opacity = haloOpacity;
      brakeHaloMeshes[i].scale.set(haloScale, haloScale, 1);
    }
  };

  const setHeadlightsEnabled = (enabled: boolean, intensityScale = 1): void => {
    if (isGhost) return;
    const scale = clamp(intensityScale, 0, 2);
    headlightLedMat.emissiveIntensity = enabled ? 3.2 * Math.max(0.55, scale) : 0.85;
    drlLedMat.emissiveIntensity = enabled ? 2.6 * Math.max(0.65, scale) : 1.35;

    for (const spot of headlightSpots) {
      spot.visible = enabled && scale > 0.01;
      spot.intensity = enabled ? baseSpotIntensity * scale : 0;
    }

    const showBeams = enabled && scale > 0.05;
    for (let i = 0; i < headlightBeams.length; i++) {
      headlightBeams[i].visible = showBeams;
      beamMaterials[i].opacity = showBeams ? clamp(0.12 * scale, 0, 0.2) : 0;
    }
  };

  const dispose = (): void => {
    for (const geo of tracker.geometries) {
      geo.dispose();
    }
    for (const mat of tracker.materials) {
      mat.dispose();
    }
    for (const tex of tracker.textures) {
      tex.dispose();
    }
    tracker.geometries.length = 0;
    tracker.materials.length = 0;
    tracker.textures.length = 0;
  };

  return {
    spec,
    root,
    chassis,
    wheels: {
      fl: flUnit.pivotGroup,
      fr: frUnit.pivotGroup,
      rl: rlUnit.pivotGroup,
      rr: rrUnit.pivotGroup,
    },
    wheelMeshes,
    brakeLights,
    headlightSpots,
    headlightBeams,
    exhaustPositions,
    wheelContactOffsets,
    cameraAnchors: calculateCameraAnchors(dim),
    setBrakeIntensity,
    setHeadlightsEnabled,
    dispose,
  };
}
