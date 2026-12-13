import * as THREE from 'three';
import type { QualityLevel, TrackDefinition, TrackTextureSet } from '../types';

export interface EnvironmentTextureMaps {
  // Canyon
  sandstoneMap?: THREE.CanvasTexture;
  sandstoneBumpMap?: THREE.CanvasTexture;
  desertFloorMap?: THREE.CanvasTexture;
  guardrailMap?: THREE.CanvasTexture;
  // Pass
  alpineRockMap?: THREE.CanvasTexture;
  alpineRockBumpMap?: THREE.CanvasTexture;
  alpineFloorMap?: THREE.CanvasTexture;
  pineFoliageMap?: THREE.CanvasTexture;
  chaletFacadeMap?: THREE.CanvasTexture;
  chaletEmissiveMap?: THREE.CanvasTexture;
  stoneGalleryMap?: THREE.CanvasTexture;
  // Port
  warehouseFacadeMap?: THREE.CanvasTexture;
  warehouseEmissiveMap?: THREE.CanvasTexture;
  containerMap?: THREE.CanvasTexture;
  containerBumpMap?: THREE.CanvasTexture;
  portGroundMap?: THREE.CanvasTexture;
  // Shared
  sponsorBannerMap: THREE.CanvasTexture;
  lightHaloMap: THREE.CanvasTexture;
  lightConeMap: THREE.CanvasTexture;
}

const ENV_TEXTURE_REGISTRY = new WeakMap<TrackTextureSet, EnvironmentTextureMaps>();

export function getEnvironmentTextures(
  textures: TrackTextureSet
): EnvironmentTextureMaps | undefined {
  return ENV_TEXTURE_REGISTRY.get(textures);
}

function nextFrameYield(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

function hash2D(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

/**
 * Strictly periodic 2D value noise in [0, 1] so procedural textures tile
 * seamlessly along U and V without visible seams.
 */
function periodicNoise(
  u: number,
  v: number,
  periodX: number,
  periodY: number,
  seed: number
): number {
  const fx = u * periodX;
  const fy = v * periodY;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);

  const ix0 = ((x0 % periodX) + periodX) % periodX;
  const ix1 = (ix0 + 1) % periodX;
  const iy0 = ((y0 % periodY) + periodY) % periodY;
  const iy1 = (iy0 + 1) % periodY;

  const n00 = hash2D(ix0, iy0, seed);
  const n10 = hash2D(ix1, iy0, seed);
  const n01 = hash2D(ix0, iy1, seed);
  const n11 = hash2D(ix1, iy1, seed);

  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

function periodicFbm(
  u: number,
  v: number,
  basePeriodX: number,
  basePeriodY: number,
  octaves: number,
  seed: number
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = basePeriodX;
  let py = basePeriodY;
  for (let o = 0; o < octaves; o++) {
    sum += periodicNoise(u, v, px, py, seed + o * 97) * amp;
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
  }
  return sum / norm;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : v | 0;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function configureTexture(
  canvas: HTMLCanvasElement,
  renderer: THREE.WebGLRenderer,
  anisotropy: number,
  isColor: boolean,
  wrapS: THREE.Wrapping = THREE.RepeatWrapping,
  wrapT: THREE.Wrapping = THREE.RepeatWrapping
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = wrapS;
  tex.wrapT = wrapT;
  tex.anisotropy = anisotropy;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  if (isColor) {
    tex.colorSpace = THREE.SRGBColorSpace;
  }
  tex.needsUpdate = true;
  renderer.initTexture(tex);
  return tex;
}

/**
 * Generates sleek, realistic motorsport asphalt albedo, fine-grain subtle normal map,
 * and physically calibrated roughness map (with dark mirror puddles on wet Port).
 */
function buildAsphaltTextures(
  definition: TrackDefinition,
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): {
  asphaltMap: THREE.CanvasTexture;
  asphaltNormalMap: THREE.CanvasTexture;
  asphaltRoughnessMap: THREE.CanvasTexture;
} {
  const id = definition.id;
  const wetness = definition.atmosphere.wetness;
  const isWet = wetness > 0.5;

  const albedoCanvas = makeCanvas(size, size);
  const albedoCtx = albedoCanvas.getContext('2d')!;
  const albedoImg = albedoCtx.createImageData(size, size);
  const albedoData = albedoImg.data;

  const roughCanvas = makeCanvas(size, size);
  const roughCtx = roughCanvas.getContext('2d')!;
  const roughImg = roughCtx.createImageData(size, size);
  const roughData = roughImg.data;

  const heightField = new Float32Array(size * size);

  // Sleek dark motorsport tarmac base RGB (sRGB)
  const baseR = id === 'canyon' ? 54 : id === 'pass' ? 46 : 26;
  const baseG = id === 'canyon' ? 50 : id === 'pass' ? 50 : 30;
  const baseB = id === 'canyon' ? 49 : id === 'pass' ? 58 : 37;

  // Trackside dust / grit tint near outer borders
  const edgeR = id === 'canyon' ? 142 : id === 'pass' ? 84 : 40;
  const edgeG = id === 'canyon' ? 78 : id === 'pass' ? 91 : 46;
  const edgeB = id === 'canyon' ? 48 : id === 'pass' ? 104 : 54;

  const seedBase = id === 'canyon' ? 17 : id === 'pass' ? 53 : 109;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p4 = idx * 4;

      // Smooth fine-grain motorsport aggregate (no chunky pebble noise!)
      const macro = periodicFbm(u, v, 4, 4, 3, seedBase);
      const medium = periodicFbm(u, v, 14, 14, 3, seedBase + 11);
      const fineSmooth = periodicNoise(u, v, 48, 48, seedBase + 23);
      const micro = hash2D(x, y, seedBase + 41);

      // Subtle seamless longitudinal tar repair seams
      const seamWarp = (periodicNoise(u, v, 4, 8, seedBase + 131) - 0.5) * 0.032;
      const seamDist1 = Math.abs(u - 0.24 + seamWarp);
      const seamDist2 = Math.abs(u - 0.76 - seamWarp * 0.8);
      const seamMask =
        (1 - smoothstep(0.0009, 0.0032, seamDist1)) *
          smoothstep(0.38, 0.78, periodicNoise(u, v, 3, 10, seedBase + 157)) +
        (1 - smoothstep(0.0009, 0.0032, seamDist2)) *
          smoothstep(0.44, 0.82, periodicNoise(u, v, 3, 9, seedBase + 181));
      const tarSeam = Math.min(1, seamMask);

      // Realistic rubberized darker racing line along twin tire tracks + apex polish
      const trackL = Math.exp(-Math.pow((u - 0.305) / 0.092, 2));
      const trackR = Math.exp(-Math.pow((u - 0.695) / 0.092, 2));
      const rubberWear = Math.max(trackL, trackR) * (0.85 + 0.15 * macro);

      // Subtle rubber marble / dust edge near outer curbs
      const edgeDist = Math.min(u, 1 - u);
      const edgeDust = (1 - smoothstep(0.012, 0.095, edgeDist)) * (0.4 + 0.6 * medium);

      // Sleek elongated rain puddles on wet Port, subtle damp patches on Pass
      let puddle = 0;
      if (isWet) {
        // Elongated along V (direction of road drainage & tire troughs)
        const puddleBase = periodicFbm(u, v, 5, 3, 4, seedBase + 211);
        const puddleDetail = periodicNoise(u, v, 10, 6, seedBase + 227);
        const puddleBias = puddleBase * 0.82 + puddleDetail * 0.18 + rubberWear * 0.09 - Math.abs(u - 0.5) * 0.04;
        puddle = smoothstep(0.51, 0.65, puddleBias);
      } else if (wetness > 0.12) {
        const dampNoise = periodicFbm(u, v, 4, 4, 3, seedBase + 233);
        puddle = smoothstep(0.64, 0.83, dampNoise) * 0.28;
      }

      // Fine subtle asphalt grain color (sleek & restrained)
      const grainDelta =
        (macro - 0.5) * 11 +
        (medium - 0.5) * 9 +
        (fineSmooth - 0.5) * 8 +
        (micro - 0.5) * 6;
      const microMineral = micro > 0.965 ? (isWet ? 8 : 14) : 0;

      let r = baseR + grainDelta + microMineral;
      let g = baseG + grainDelta + microMineral;
      let b = baseB + grainDelta + microMineral;

      // Darken rubberized racing line
      const rubberDarken = 1 - rubberWear * (isWet ? 0.18 : 0.26);
      r *= rubberDarken;
      g *= rubberDarken;
      b *= rubberDarken;

      // Subtle dark tar seams
      if (tarSeam > 0.01) {
        const cm = 1 - tarSeam * 0.42;
        r *= cm;
        g *= cm;
        b *= cm;
      }

      // Subtle dusty edge transition
      const dustMix = edgeDust * (id === 'canyon' ? 0.52 : id === 'pass' ? 0.30 : 0.16);
      r = lerp(r, edgeR, dustMix);
      g = lerp(g, edgeG, dustMix);
      b = lerp(b, edgeB, dustMix);

      // Deep dark mirror darkening inside wet rain puddles
      if (puddle > 0.01) {
        const wetDark = 1 - puddle * (isWet ? 0.46 : 0.22);
        r *= wetDark;
        g *= wetDark;
        b *= wetDark;
      }

      // Clean painted motorsport edge lines & dashed centerlines (slight tire wear)
      const paintWear = 0.86 + 0.14 * medium;
      const leftEdgeLine =
        smoothstep(0.032, 0.0355, u) * (1 - smoothstep(0.050, 0.0535, u));
      const rightEdgeLine =
        smoothstep(0.9465, 0.950, u) * (1 - smoothstep(0.9645, 0.968, u));
      const edgeLine = Math.max(leftEdgeLine, rightEdgeLine);

      const dashCycle = (v * 2) % 1;
      const dashMask =
        smoothstep(0.08, 0.115, dashCycle) * (1 - smoothstep(0.56, 0.595, dashCycle));
      const centerLine =
        (1 - smoothstep(0.0055, 0.0095, Math.abs(u - 0.5))) * dashMask;

      let paintMask = 0;
      if (edgeLine > 0.01) {
        const pr = id === 'port' ? 236 : 242;
        const pg = id === 'port' ? 206 : 239;
        const pb = id === 'port' ? 132 : 232;
        const alpha = edgeLine * paintWear * (isWet ? 0.86 : 0.95);
        r = lerp(r, pr, alpha);
        g = lerp(g, pg, alpha);
        b = lerp(b, pb, alpha);
        paintMask = Math.max(paintMask, edgeLine);
      }

      if (centerLine > 0.01) {
        const pr = id === 'canyon' ? 242 : id === 'pass' ? 232 : 210;
        const pg = id === 'canyon' ? 178 : id === 'pass' ? 234 : 220;
        const pb = id === 'canyon' ? 68 : id === 'pass' ? 240 : 234;
        const alpha = centerLine * paintWear * (id === 'port' ? 0.58 : 0.84);
        r = lerp(r, pr, alpha);
        g = lerp(g, pg, alpha);
        b = lerp(b, pb, alpha);
        paintMask = Math.max(paintMask, centerLine);
      }

      albedoData[p4] = clampByte(r);
      albedoData[p4 + 1] = clampByte(g);
      albedoData[p4 + 2] = clampByte(b);
      albedoData[p4 + 3] = 255;

      // Sleek fine-grain heightfield (gentle micro-relief, NOT coarse gravel!)
      const rawHeight =
        0.5 +
        (medium - 0.5) * 0.18 +
        (fineSmooth - 0.5) * 0.14 +
        (micro - 0.5) * 0.055 -
        tarSeam * 0.16 +
        paintMask * 0.03;
      const flatWaterLevel = 0.51;
      heightField[idx] = lerp(rawHeight, flatWaterLevel, puddle * 0.96);

      // Calibrated roughness (0..1 stored in 0..255 with material.roughness = 1.0)
      let rough: number;
      if (isWet) {
        const dampRough = 0.30 + medium * 0.14 + (fineSmooth - 0.5) * 0.04 - rubberWear * 0.05;
        const puddleRough = 0.062 + fineSmooth * 0.028;
        rough = lerp(dampRough, puddleRough, puddle);
      } else if (id === 'pass') {
        const dryRough = 0.50 + medium * 0.16 + (fineSmooth - 0.5) * 0.05 - rubberWear * 0.07;
        rough = lerp(dryRough, 0.25, puddle);
      } else {
        rough = 0.62 + medium * 0.16 + (fineSmooth - 0.5) * 0.05 - rubberWear * 0.11 + edgeDust * 0.08;
      }
      if (paintMask > 0.2) {
        rough = lerp(rough, isWet ? 0.13 : 0.44, paintMask * 0.35);
      }
      const rByte = clampByte(Math.max(0.055, Math.min(0.95, rough)) * 255);
      roughData[p4] = rByte;
      roughData[p4 + 1] = rByte;
      roughData[p4 + 2] = rByte;
      roughData[p4 + 3] = 255;
    }
  }

  albedoCtx.putImageData(albedoImg, 0, 0);
  roughCtx.putImageData(roughImg, 0, 0);

  // Subtle sleek Sobel 3x3 height-to-normal conversion (strictly periodic wrap)
  const normalCanvas = makeCanvas(size, size);
  const normalCtx = normalCanvas.getContext('2d')!;
  const normalImg = normalCtx.createImageData(size, size);
  const normalData = normalImg.data;
  const strength = isWet ? 0.92 : 1.18;

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;

      const tl = heightField[ym * size + xm];
      const tc = heightField[ym * size + x];
      const tr = heightField[ym * size + xp];
      const ml = heightField[y * size + xm];
      const mr = heightField[y * size + xp];
      const bl = heightField[yp * size + xm];
      const bc = heightField[yp * size + x];
      const br = heightField[yp * size + xp];

      const dx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * strength;
      const dy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * strength;
      const dz = 1.0;
      const invLen = 1 / Math.hypot(dx, dy, dz);

      const p4 = (y * size + x) * 4;
      normalData[p4] = clampByte((-dx * invLen * 0.5 + 0.5) * 255);
      normalData[p4 + 1] = clampByte((-dy * invLen * 0.5 + 0.5) * 255);
      normalData[p4 + 2] = clampByte((dz * invLen * 0.5 + 0.5) * 255);
      normalData[p4 + 3] = 255;
    }
  }
  normalCtx.putImageData(normalImg, 0, 0);

  return {
    asphaltMap: configureTexture(albedoCanvas, renderer, anisotropy, true),
    asphaltNormalMap: configureTexture(normalCanvas, renderer, anisotropy, false),
    asphaltRoughnessMap: configureTexture(roughCanvas, renderer, anisotropy, false),
  };
}

/**
 * Apex rumble curb stripes (red/white for canyon & pass, hazard amber/charcoal for port).
 */
function buildCurbTexture(
  definition: TrackDefinition,
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  const isPort = definition.id === 'port';

  const colorA = isPort ? '#f2a71e' : '#cc2f26';
  const colorB = isPort ? '#1d232d' : '#eeeae2';

  const stripes = 4;
  const stripeH = size / stripes;

  for (let i = 0; i < stripes; i++) {
    ctx.fillStyle = i % 2 === 0 ? colorA : colorB;
    ctx.fillRect(0, i * stripeH, size, stripeH);

    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    ctx.fillRect(0, i * stripeH + 2, size, 4);
    ctx.fillStyle = 'rgba(0,0,0,0.34)';
    ctx.fillRect(0, (i + 1) * stripeH - 4, size, 4);
  }

  const img = ctx.getImageData(0, 0, size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = periodicNoise(u, v, 12, 16, 401);
      const fine = hash2D(x, y, 419);
      const rib = Math.sin(v * Math.PI * 32) * 6;
      const scuff = Math.exp(-Math.pow((u - 0.25) / 0.22, 2)) * (0.4 + 0.6 * n) * 26;
      const delta = (fine - 0.5) * 12 + rib - scuff;
      const p4 = (y * size + x) * 4;
      d[p4] = clampByte(d[p4] + delta);
      d[p4 + 1] = clampByte(d[p4 + 1] + delta);
      d[p4 + 2] = clampByte(d[p4 + 2] + delta);
    }
  }
  ctx.putImageData(img, 0, 0);

  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * Track-specific shoulder surface (desert terracotta dirt / alpine gravel / wet dock concrete).
 */
function buildShoulderTexture(
  definition: TrackDefinition,
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const id = definition.id;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const p4 = (y * size + x) * 4;

      const fbm = periodicFbm(u, v, 6, 6, 4, 601 + id.length * 13);
      const fine = hash2D(x, y, 643);
      const pebble = hash2D(x >> 1, y >> 1, 677);

      let r: number;
      let g: number;
      let b: number;

      if (id === 'canyon') {
        const ripple = Math.sin((u * 8 + fbm * 2.2) * Math.PI * 2) * 9;
        r = 166 + (fbm - 0.5) * 46 + (fine - 0.5) * 18 + ripple;
        g = 94 + (fbm - 0.5) * 32 + (fine - 0.5) * 14 + ripple * 0.55;
        b = 56 + (fbm - 0.5) * 22 + (fine - 0.5) * 12;
        if (pebble > 0.93) {
          r += 26;
          g += 18;
          b += 10;
        }
      } else if (id === 'pass') {
        const frost = smoothstep(0.68, 0.88, fbm) * 45;
        r = 76 + (fbm - 0.5) * 34 + (fine - 0.5) * 20 + frost;
        g = 84 + (fbm - 0.5) * 34 + (fine - 0.5) * 20 + frost * 1.05;
        b = 98 + (fbm - 0.5) * 36 + (fine - 0.5) * 20 + frost * 1.15;
        if (pebble > 0.91) {
          r += 24;
          g += 25;
          b += 28;
        }
      } else {
        const slabU = (u * 2) % 1;
        const slabV = (v * 4) % 1;
        const seam =
          slabU < 0.018 || slabU > 0.982 || slabV < 0.015 || slabV > 0.985 ? 0.52 : 1.0;
        const damp = smoothstep(0.45, 0.72, periodicFbm(u, v, 3, 4, 3, 719));
        const wetScale = 1 - damp * 0.30;
        r = (58 + (fbm - 0.5) * 22 + (fine - 0.5) * 10) * seam * wetScale;
        g = (65 + (fbm - 0.5) * 22 + (fine - 0.5) * 10) * seam * wetScale;
        b = (76 + (fbm - 0.5) * 24 + (fine - 0.5) * 10) * seam * wetScale;
      }

      d[p4] = clampByte(r);
      d[p4 + 1] = clampByte(g);
      d[p4 + 2] = clampByte(b);
      d[p4 + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * High-visibility reflective corner chevron sign texture (`>>>`).
 */
function buildChevronTexture(
  definition: TrackDefinition,
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const w = size;
  const h = Math.max(128, size >> 1);
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  const id = definition.id;

  const bgColor = id === 'canyon' ? '#c92d1f' : '#101624';
  const arrowColor = id === 'canyon' ? '#fff7eb' : id === 'pass' ? '#ffbe2b' : '#ffd036';
  const borderColor = id === 'canyon' ? '#f8e6d0' : '#ffbe2b';

  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, w, h);

  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(255,255,255,0.16)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.0)');
  grad.addColorStop(1, 'rgba(0,0,0,0.22)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = arrowColor;
  const count = 3;
  const stepX = w / (count + 0.55);
  const thickness = stepX * 0.44;
  const tipOffset = h * 0.36;
  const padY = h * 0.12;

  for (let i = 0; i < count; i++) {
    const x0 = w * 0.08 + i * stepX;
    ctx.beginPath();
    ctx.moveTo(x0, padY);
    ctx.lineTo(x0 + thickness, padY);
    ctx.lineTo(x0 + thickness + tipOffset, h * 0.5);
    ctx.lineTo(x0 + thickness, h - padY);
    ctx.lineTo(x0, h - padY);
    ctx.lineTo(x0 + tipOffset, h * 0.5);
    ctx.closePath();
    ctx.fill();
  }

  ctx.strokeStyle = borderColor;
  ctx.lineWidth = Math.max(4, h * 0.045);
  ctx.strokeRect(
    ctx.lineWidth * 0.6,
    ctx.lineWidth * 0.6,
    w - ctx.lineWidth * 1.2,
    h - ctx.lineWidth * 1.2
  );

  return configureTexture(
    canvas,
    renderer,
    anisotropy,
    true,
    THREE.ClampToEdgeWrapping,
    THREE.ClampToEdgeWrapping
  );
}

/**
 * Crisp checkered start/finish line ribbon + stop bars texture.
 */
function buildStartGridTexture(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const w = size;
  const h = Math.max(128, size >> 2);
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, w, h);

  const borderH = Math.round(h * 0.1);
  ctx.fillStyle = '#f2f0ea';
  ctx.fillRect(0, 0, w, borderH);
  ctx.fillRect(0, h - borderH, w, borderH);

  const cols = 16;
  const rows = 3;
  const innerTop = borderH;
  const innerH = h - borderH * 2;
  const cellW = w / cols;
  const cellH = innerH / rows;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const isWhite = (r + c) % 2 === 0;
      ctx.fillStyle = isWhite ? '#f3f1eb' : '#181b22';
      ctx.fillRect(c * cellW, innerTop + r * cellH, cellW + 0.5, cellH + 0.5);
    }
  }

  ctx.fillStyle = 'rgba(20, 22, 26, 0.16)';
  ctx.fillRect(w * 0.24, 0, w * 0.11, h);
  ctx.fillRect(w * 0.65, 0, w * 0.11, h);

  return configureTexture(
    canvas,
    renderer,
    anisotropy,
    true,
    THREE.ClampToEdgeWrapping,
    THREE.ClampToEdgeWrapping
  );
}

// ============================================================================
// NEW HIGH-CRAFT ENVIRONMENT PBR TEXTURES
// ============================================================================

/**
 * CANYON: Stratified Utah / Monument Valley sandstone cliff texture + bump map.
 * Rich horizontal sedimentary bands (terracotta, burnt sienna, ochre, golden buff,
 * dark canyon fissures) plus vertical erosion & desert varnish streaks.
 */
function buildStratifiedSandstoneTextures(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): { sandstoneMap: THREE.CanvasTexture; sandstoneBumpMap: THREE.CanvasTexture } {
  const albedoCanvas = makeCanvas(size, size);
  const aCtx = albedoCanvas.getContext('2d')!;
  const aImg = aCtx.createImageData(size, size);
  const ad = aImg.data;

  const bumpCanvas = makeCanvas(size, size);
  const bCtx = bumpCanvas.getContext('2d')!;
  const bImg = bCtx.createImageData(size, size);
  const bd = bImg.data;

  // Geological sedimentary strata palette (Monument Valley / Navajo Sandstone)
  const palette: Array<[number, number, number]> = [
    [162, 68, 39],  // deep terracotta
    [194, 92, 48],  // burnt sienna
    [216, 134, 70], // warm ochre
    [228, 168, 102],// sunlit sandstone buff
    [136, 52, 34],  // iron-oxide redrock
    [186, 102, 56], // copper canyon
    [206, 144, 86], // pale desert buff
    [122, 47, 31],  // recessed canyon clay
  ];

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const p4 = (y * size + x) * 4;

      // Gently warped sedimentary bedding coordinate
      const bedWarp = (periodicFbm(u, v, 3, 2, 3, 811) - 0.5) * 0.075;
      const sv = ((v + bedWarp) % 1 + 1) % 1;

      // Multi-frequency horizontal strata layers
      const bandPos = sv * 16.0;
      const bandIdx = Math.floor(bandPos) % palette.length;
      const bandNext = (bandIdx + 1) % palette.length;
      const bandFrac = smoothstep(0.18, 0.85, bandPos - Math.floor(bandPos));

      const c0 = palette[bandIdx];
      const c1 = palette[bandNext];
      let r = lerp(c0[0], c1[0], bandFrac);
      let g = lerp(c0[1], c1[1], bandFrac);
      let b = lerp(c0[2], c1[2], bandFrac);

      // Fine horizontal lamination micro-bands
      const fineStrata = Math.sin(sv * Math.PI * 52.0) * 0.5 + 0.5;
      const medStrata = Math.sin(sv * Math.PI * 24.0 + 1.3) * 0.5 + 0.5;
      const rockFbm = periodicFbm(u, v, 8, 12, 4, 829);
      const grain = hash2D(x, y, 853);

      // Recessed horizontal bedding fissures (dark crevices between rock ledges!)
      const fissureWave = Math.abs(Math.sin(sv * Math.PI * 10.0));
      const fissureNoise = periodicNoise(u, v, 10, 4, 877);
      const fissure = (1 - smoothstep(0.02, 0.14, fissureWave)) * (0.45 + 0.55 * fissureNoise);

      // Vertical desert rain-wash & manganese desert-varnish erosion streaks
      const streakNoise = periodicFbm(u, v, 20, 3, 3, 907);
      const varnish = smoothstep(0.58, 0.84, streakNoise) * 0.34;
      const verticalCrack =
        (1 - smoothstep(0.015, 0.045, Math.abs(periodicNoise(u, v, 14, 4, 929) - 0.5))) * 0.35;

      // Apply shading variations
      const strataLift = (fineStrata - 0.5) * 18 + (medStrata - 0.5) * 22 + (rockFbm - 0.5) * 30 + (grain - 0.5) * 12;
      r += strataLift;
      g += strataLift * 0.82;
      b += strataLift * 0.65;

      // Darken recessed bedding crevices & vertical cracks
      const creviceDark = 1 - fissure * 0.58 - verticalCrack * 0.38;
      r *= creviceDark;
      g *= creviceDark;
      b *= creviceDark;

      // Desert varnish dark plum-brown vertical water streaks
      r = lerp(r, 68, varnish);
      g = lerp(g, 38, varnish);
      b = lerp(b, 34, varnish);

      ad[p4] = clampByte(r);
      ad[p4 + 1] = clampByte(g);
      ad[p4 + 2] = clampByte(b);
      ad[p4 + 3] = 255;

      // Bump height: protruding sandstone ledges, deep horizontal fissures, vertical erosion grooves
      const ledgeHeight =
        0.55 +
        (medStrata - 0.5) * 0.28 +
        (fineStrata - 0.5) * 0.16 +
        (rockFbm - 0.5) * 0.22 -
        fissure * 0.45 -
        verticalCrack * 0.28 -
        varnish * 0.12;
      const bByte = clampByte(ledgeHeight * 255);
      bd[p4] = bByte;
      bd[p4 + 1] = bByte;
      bd[p4 + 2] = bByte;
      bd[p4 + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  bCtx.putImageData(bImg, 0, 0);

  return {
    sandstoneMap: configureTexture(albedoCanvas, renderer, anisotropy, true),
    sandstoneBumpMap: configureTexture(bumpCanvas, renderer, anisotropy, false),
  };
}

/**
 * CANYON: Wind-rippled terracotta desert floor with ochre sandstone washes & gravel arroyos.
 */
function buildDesertFloorTexture(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const p4 = (y * size + x) * 4;

      const macro = periodicFbm(u, v, 3, 3, 4, 1009);
      const detail = periodicFbm(u, v, 12, 12, 3, 1031);
      const fine = hash2D(x, y, 1049);

      // Wind-blown sand ripples
      const ripple = Math.sin((u * 14 + v * 6 + macro * 2.8) * Math.PI * 2) * 8;
      // Ochre dry sandstone wash patches vs darker burnt terracotta earth
      const wash = smoothstep(0.42, 0.72, macro);
      const scrubPatch = smoothstep(0.68, 0.86, detail);

      let r = lerp(146, 204, wash) + (detail - 0.5) * 26 + ripple + (fine - 0.5) * 14;
      let g = lerp(74, 124, wash) + (detail - 0.5) * 20 + ripple * 0.65 + (fine - 0.5) * 10;
      let b = lerp(46, 72, wash) + (detail - 0.5) * 14 + ripple * 0.35 + (fine - 0.5) * 8;

      // Subtle dry desert scrub-sage & pebble mottling
      r = lerp(r, 114, scrubPatch * 0.32);
      g = lerp(g, 92, scrubPatch * 0.32);
      b = lerp(b, 56, scrubPatch * 0.32);

      d[p4] = clampByte(r);
      d[p4 + 1] = clampByte(g);
      d[p4 + 2] = clampByte(b);
      d[p4 + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * CANYON: Galvanized corrugated steel W-beam highway guardrail texture.
 */
function buildGuardrailTexture(
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const canvas = makeCanvas(256, 128);
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0.0, '#7c828a');
  grad.addColorStop(0.18, '#c8cdd4');
  grad.addColorStop(0.32, '#8b9098');
  grad.addColorStop(0.50, '#5a5f68');
  grad.addColorStop(0.68, '#c2c7ce');
  grad.addColorStop(0.84, '#7f848c');
  grad.addColorStop(1.0, '#4f545c');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 128);

  // Subtle desert dust along lower lip + galvanized splice seam & bolts
  const dustGrad = ctx.createLinearGradient(0, 90, 0, 128);
  dustGrad.addColorStop(0, 'rgba(155, 86, 52, 0)');
  dustGrad.addColorStop(1, 'rgba(155, 86, 52, 0.38)');
  ctx.fillStyle = dustGrad;
  ctx.fillRect(0, 90, 256, 38);

  // Panel overlap seam & rivets
  ctx.fillStyle = 'rgba(30,32,36,0.45)';
  ctx.fillRect(126, 0, 3, 128);
  ctx.fillStyle = 'rgba(240,244,250,0.45)';
  for (const by of [24, 64, 102]) {
    ctx.beginPath();
    ctx.arc(118, by, 3.5, 0, Math.PI * 2);
    ctx.arc(138, by, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Amber highway reflector tabs
  ctx.fillStyle = '#ffbb42';
  ctx.fillRect(54, 54, 14, 20);
  ctx.fillRect(186, 54, 14, 20);

  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * PASS: Snow-veined Alpine Granite Cliff texture + bump map.
 * Dark blue-grey fractured granite rock with diagonal strata, mossy crevices & crisp snow ledges.
 */
function buildAlpineRockTextures(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): { alpineRockMap: THREE.CanvasTexture; alpineRockBumpMap: THREE.CanvasTexture } {
  const albedoCanvas = makeCanvas(size, size);
  const aCtx = albedoCanvas.getContext('2d')!;
  const aImg = aCtx.createImageData(size, size);
  const ad = aImg.data;

  const bumpCanvas = makeCanvas(size, size);
  const bCtx = bumpCanvas.getContext('2d')!;
  const bImg = bCtx.createImageData(size, size);
  const bd = bImg.data;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const p4 = (y * size + x) * 4;

      const fbm1 = periodicFbm(u, v, 5, 5, 4, 1103);
      const fbm2 = periodicFbm(u, v, 14, 14, 3, 1129);
      const grain = hash2D(x, y, 1151);

      // Diagonal granite fracture strata
      const diagCoord = (u * 2.0 + v * 5.0 + fbm1 * 0.85) * Math.PI * 2;
      const strata = Math.sin(diagCoord) * 0.5 + 0.5;
      const crackLine = 1 - smoothstep(0.03, 0.14, Math.abs(Math.sin(diagCoord * 0.5)));

      // Crisp horizontal snow-dusted rock ledges catching twilight sky!
      const ledgeSignal =
        Math.sin((v * 7.0 + fbm1 * 0.75) * Math.PI * 2) * 0.5 + 0.5;
      const snowLedge =
        smoothstep(0.68, 0.86, ledgeSignal * 0.72 + fbm2 * 0.45) * (1 - crackLine * 0.7);

      // Subtle alpine moss / dark pine lichen in damp crevices
      const moss = smoothstep(0.62, 0.82, periodicFbm(u, v, 8, 8, 3, 1171)) * (1 - snowLedge);

      // Dark alpine slate-granite base
      let r = 52 + fbm1 * 34 + strata * 18 + (fbm2 - 0.5) * 22 + (grain - 0.5) * 12;
      let g = 60 + fbm1 * 36 + strata * 19 + (fbm2 - 0.5) * 22 + (grain - 0.5) * 12;
      let b = 76 + fbm1 * 42 + strata * 22 + (fbm2 - 0.5) * 24 + (grain - 0.5) * 12;

      // Darken fracture cracks
      const crackMul = 1 - crackLine * 0.55;
      r *= crackMul;
      g *= crackMul;
      b *= crackMul;

      // Blend mossy alpine lichen tint
      r = lerp(r, 42, moss * 0.42);
      g = lerp(g, 62, moss * 0.42);
      b = lerp(b, 54, moss * 0.42);

      // Blend crisp twilight-blue snow ledges
      r = lerp(r, 214, snowLedge * 0.88);
      g = lerp(g, 224, snowLedge * 0.88);
      b = lerp(b, 242, snowLedge * 0.88);

      ad[p4] = clampByte(r);
      ad[p4 + 1] = clampByte(g);
      ad[p4 + 2] = clampByte(b);
      ad[p4 + 3] = 255;

      const h =
        0.5 +
        (fbm1 - 0.5) * 0.34 +
        (strata - 0.5) * 0.24 +
        (fbm2 - 0.5) * 0.18 -
        crackLine * 0.42 +
        snowLedge * 0.16;
      const bByte = clampByte(h * 255);
      bd[p4] = bByte;
      bd[p4 + 1] = bByte;
      bd[p4 + 2] = bByte;
      bd[p4 + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  bCtx.putImageData(bImg, 0, 0);

  return {
    alpineRockMap: configureTexture(albedoCanvas, renderer, anisotropy, true),
    alpineRockBumpMap: configureTexture(bumpCanvas, renderer, anisotropy, false),
  };
}

/**
 * PASS: Alpine mountain hillside ground (pine-needle forest floor, rocky scree, frost patches).
 */
function buildAlpineFloorTexture(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const p4 = (y * size + x) * 4;

      const macro = periodicFbm(u, v, 4, 4, 4, 1213);
      const detail = periodicFbm(u, v, 16, 16, 3, 1237);
      const fine = hash2D(x, y, 1259);

      const rockPatch = smoothstep(0.55, 0.78, macro);
      const snowDust = smoothstep(0.66, 0.85, detail * 0.65 + macro * 0.45);

      // Deep pine-needle & alpine moss base
      let r = lerp(34, 72, rockPatch) + (detail - 0.5) * 20 + (fine - 0.5) * 10;
      let g = lerp(48, 80, rockPatch) + (detail - 0.5) * 22 + (fine - 0.5) * 10;
      let b = lerp(52, 94, rockPatch) + (detail - 0.5) * 24 + (fine - 0.5) * 10;

      // Frosted snow-dusted alpine heather patches
      r = lerp(r, 178, snowDust * 0.45);
      g = lerp(g, 192, snowDust * 0.45);
      b = lerp(b, 214, snowDust * 0.45);

      d[p4] = clampByte(r);
      d[p4 + 1] = clampByte(g);
      d[p4 + 2] = clampByte(b);
      d[p4 + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * PASS: Layered conifer spruce/pine needle branch spray texture (neutral-bright so instanceColor tints cleanly).
 */
function buildPineFoliageTexture(
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const size = 256;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#9aa8a4';
  ctx.fillRect(0, 0, size, size);

  // Overlapping needle spray fronds from top to bottom
  for (let row = 0; row < 14; row++) {
    const yBase = (row / 14) * size;
    for (let col = 0; col < 10; col++) {
      const xCenter = ((col + (row % 2) * 0.5) / 10) * size;
      const shade = 138 + ((row * 37 + col * 73) % 58);
      ctx.strokeStyle = `rgb(${shade - 12}, ${shade + 14}, ${shade + 4})`;
      ctx.lineWidth = 3;
      for (let n = -4; n <= 4; n++) {
        ctx.beginPath();
        ctx.moveTo(xCenter, yBase);
        ctx.lineTo(xCenter + n * 5.2, yBase + 22 + Math.abs(n) * 1.4);
        ctx.stroke();
      }
      // Subtle frost/snow glint on upper tips
      if ((row + col) % 3 === 0) {
        ctx.fillStyle = 'rgba(225, 236, 250, 0.32)';
        ctx.fillRect(xCenter - 8, yBase + 2, 16, 4);
      }
    }
  }

  // Soft vertical AO darkening toward bottom of each tier
  const ao = ctx.createLinearGradient(0, 0, 0, size);
  ao.addColorStop(0, 'rgba(255,255,255,0.16)');
  ao.addColorStop(0.65, 'rgba(0,0,0,0.0)');
  ao.addColorStop(1, 'rgba(0,0,0,0.42)');
  ctx.fillStyle = ao;
  ctx.fillRect(0, 0, size, size);

  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * PASS: Illuminated stone-and-timber Alpine Chalet facade + emissive window map.
 */
function buildChaletFacadeTextures(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): { chaletFacadeMap: THREE.CanvasTexture; chaletEmissiveMap: THREE.CanvasTexture } {
  const albedo = makeCanvas(size, size);
  const ctx = albedo.getContext('2d')!;
  const emissive = makeCanvas(size, size);
  const eCtx = emissive.getContext('2d')!;

  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  // Upper 64%: Warm dark alpine chalet timber planks
  ctx.fillStyle = '#5c3c28';
  ctx.fillRect(0, 0, size, size * 0.66);
  const plankRows = 16;
  const plankH = (size * 0.66) / plankRows;
  for (let i = 0; i < plankRows; i++) {
    const shade = i % 2 === 0 ? 'rgba(255,215,175,0.06)' : 'rgba(0,0,0,0.12)';
    ctx.fillStyle = shade;
    ctx.fillRect(0, i * plankH, size, plankH);
    ctx.fillStyle = 'rgba(20, 10, 5, 0.42)';
    ctx.fillRect(0, (i + 1) * plankH - 2, size, 2);
  }

  // Lower 34%: Rustic alpine stone masonry foundation
  const stoneTop = Math.round(size * 0.66);
  ctx.fillStyle = '#565c68';
  ctx.fillRect(0, stoneTop, size, size - stoneTop);
  const stoneRows = 6;
  const stoneH = (size - stoneTop) / stoneRows;
  for (let r = 0; r < stoneRows; r++) {
    const cols = 8;
    const sw = size / cols;
    const offset = (r % 2) * (sw * 0.5);
    for (let c = -1; c <= cols; c++) {
      const tone = 72 + ((r * 29 + (c + 2) * 53) % 36);
      ctx.fillStyle = `rgb(${tone}, ${tone + 4}, ${tone + 12})`;
      ctx.fillRect(c * sw + offset + 2, stoneTop + r * stoneH + 2, sw - 4, stoneH - 4);
    }
  }

  // Heavy structural dark timber corner & floor separator beams
  ctx.fillStyle = '#332016';
  ctx.fillRect(0, stoneTop - 8, size, 12);
  ctx.fillRect(0, Math.round(size * 0.33), size, 10);
  ctx.fillRect(0, 0, 14, size);
  ctx.fillRect(size - 14, 0, 14, size);

  // Cozy multi-pane glowing alpine chalet windows (2 upper floors + 1 ground floor)
  const winRows = [
    { y: size * 0.10, h: size * 0.16, cols: 4 },
    { y: size * 0.40, h: size * 0.18, cols: 4 },
    { y: size * 0.72, h: size * 0.17, cols: 3 },
  ];

  for (let rIdx = 0; rIdx < winRows.length; rIdx++) {
    const row = winRows[rIdx];
    const padX = size * 0.08;
    const usableW = size - padX * 2;
    const stepX = usableW / row.cols;
    const winW = stepX * 0.54;

    for (let c = 0; c < row.cols; c++) {
      const wx = padX + c * stepX + (stepX - winW) * 0.5;
      const wy = row.y;
      const lit = hash2D(c + 3, rIdx + 7, 1301) > 0.24;

      // Wooden alpine shutters & frame
      ctx.fillStyle = '#3c2519';
      ctx.fillRect(wx - 7, wy - 6, winW + 14, row.h + 12);

      if (lit) {
        const wGrad = ctx.createLinearGradient(wx, wy, wx, wy + row.h);
        wGrad.addColorStop(0, '#fff2c4');
        wGrad.addColorStop(0.55, '#ffc45e');
        wGrad.addColorStop(1, '#e88b2e');
        ctx.fillStyle = wGrad;
        ctx.fillRect(wx, wy, winW, row.h);

        eCtx.fillStyle = wGrad;
        eCtx.fillRect(wx, wy, winW, row.h);
      } else {
        ctx.fillStyle = '#1b2436';
        ctx.fillRect(wx, wy, winW, row.h);
      }

      // Crisp wooden muntin crossbars
      ctx.fillStyle = '#2d1c12';
      ctx.fillRect(wx + winW * 0.5 - 2, wy, 4, row.h);
      ctx.fillRect(wx, wy + row.h * 0.5 - 2, winW, 4);
      eCtx.fillStyle = '#000000';
      eCtx.fillRect(wx + winW * 0.5 - 2, wy, 4, row.h);
      eCtx.fillRect(wx, wy + row.h * 0.5 - 2, winW, 4);
    }
  }

  return {
    chaletFacadeMap: configureTexture(albedo, renderer, anisotropy, true),
    chaletEmissiveMap: configureTexture(emissive, renderer, anisotropy, true),
  };
}

/**
 * PASS: Heavy weathered granite ashlar masonry texture for the stone snow-shed gallery & viaducts.
 */
function buildStoneGalleryTexture(
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const w = 512;
  const h = 256;
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#262d3a';
  ctx.fillRect(0, 0, w, h);

  const rows = 8;
  const cols = 10;
  const rh = h / rows;
  const cw = w / cols;

  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * (cw * 0.5);
    for (let c = -1; c <= cols; c++) {
      const seed = hash2D(c + 10, r + 5, 1423);
      const base = Math.round(76 + seed * 34);
      ctx.fillStyle = `rgb(${base}, ${base + 5}, ${base + 14})`;
      ctx.fillRect(c * cw + off + 2, r * rh + 2, cw - 4, rh - 4);
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      ctx.fillRect(c * cw + off + 2, r * rh + 2, cw - 4, 3);
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.fillRect(c * cw + off + 2, (r + 1) * rh - 5, cw - 4, 3);
    }
  }

  // Subtle damp mineral water streaks from snow melt
  for (let i = 0; i < 24; i++) {
    const sx = hash2D(i, 1, 1451) * w;
    const sw = 6 + hash2D(i, 2, 1451) * 14;
    const g = ctx.createLinearGradient(sx, 0, sx, h);
    g.addColorStop(0, 'rgba(18, 24, 34, 0.35)');
    g.addColorStop(1, 'rgba(18, 24, 34, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(sx, 0, sw, h);
  }

  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * PORT: Illuminated Port Warehouse / Logistics Terminal Facade + Emissive Map.
 * Corrugated dark steel siding, glowing warm-amber & cool-cyan office window rows,
 * numbered loading bay doors, yellow-black safety stripes, and industrial port lettering.
 */
function buildWarehouseFacadeTextures(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): { warehouseFacadeMap: THREE.CanvasTexture; warehouseEmissiveMap: THREE.CanvasTexture } {
  const albedo = makeCanvas(size, size);
  const ctx = albedo.getContext('2d')!;
  const emissive = makeCanvas(size, size);
  const eCtx = emissive.getContext('2d')!;

  // Dark corrugated maritime steel siding
  ctx.fillStyle = '#1e2736';
  ctx.fillRect(0, 0, size, size);
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  const ribStep = Math.max(4, Math.round(size / 64));
  for (let x = 0; x < size; x += ribStep) {
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fillRect(x, 0, Math.max(1, ribStep >> 1), size);
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.fillRect(x + (ribStep >> 1), 0, Math.max(1, ribStep >> 1), size);
  }

  // Horizontal steel girders & industrial fascia header band
  const fasciaH = Math.round(size * 0.14);
  ctx.fillStyle = '#141c28';
  ctx.fillRect(0, 0, size, fasciaH);
  ctx.fillStyle = '#f0a424';
  ctx.fillRect(0, fasciaH - 6, size, 6);
  eCtx.fillStyle = '#c47914';
  eCtx.fillRect(0, fasciaH - 5, size, 4);

  // Bold industrial Cyrillic lettering on fascia (`ДОК-9 • СЕКТОР B`)
  ctx.fillStyle = '#e8f2ff';
  ctx.font = `900 ${Math.round(size * 0.068)}px system-ui, -apple-system, Segoe UI, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('ДОК-9  •  СЕКТОР B', size * 0.5, fasciaH * 0.46);

  eCtx.fillStyle = '#7ad4ff';
  eCtx.font = ctx.font;
  eCtx.textAlign = 'center';
  eCtx.textBaseline = 'middle';
  eCtx.fillText('ДОК-9  •  СЕКТОР B', size * 0.5, fasciaH * 0.46);

  // Two rows of glowing warm-amber & cool-cyan office / control windows
  const officeRows = [
    { y: size * 0.21, h: size * 0.11 },
    { y: size * 0.39, h: size * 0.11 },
  ];
  const winCols = 8;
  const colW = size / winCols;

  for (let r = 0; r < officeRows.length; r++) {
    const row = officeRows[r];
    // Horizontal concrete sill
    ctx.fillStyle = '#2d3748';
    ctx.fillRect(0, row.y + row.h, size, 6);

    for (let c = 0; c < winCols; c++) {
      const wx = c * colW + colW * 0.12;
      const ww = colW * 0.76;
      const rnd = hash2D(c + 5, r + 11, 1511);

      ctx.fillStyle = '#0e141f';
      ctx.fillRect(wx - 3, row.y - 3, ww + 6, row.h + 6);

      if (rnd > 0.22) {
        const isCyan = rnd > 0.66;
        const topCol = isCyan ? '#9ceeff' : '#fff0be';
        const botCol = isCyan ? '#2a9fd6' : '#f29b29';
        const grad = ctx.createLinearGradient(wx, row.y, wx, row.y + row.h);
        grad.addColorStop(0, topCol);
        grad.addColorStop(1, botCol);
        ctx.fillStyle = grad;
        ctx.fillRect(wx, row.y, ww, row.h);

        eCtx.fillStyle = grad;
        eCtx.fillRect(wx, row.y, ww, row.h);

        // Mullion bars
        ctx.fillStyle = '#18202c';
        ctx.fillRect(wx + ww * 0.5 - 1.5, row.y, 3, row.h);
        eCtx.fillStyle = '#000000';
        eCtx.fillRect(wx + ww * 0.5 - 1.5, row.y, 3, row.h);
      } else {
        ctx.fillStyle = '#141e2e';
        ctx.fillRect(wx, row.y, ww, row.h);
      }
    }
  }

  // Yellow-black diagonal industrial hazard safety stripe band above loading bays
  const hazardY = Math.round(size * 0.56);
  const hazardH = Math.round(size * 0.045);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, hazardY, size, hazardH);
  ctx.clip();
  ctx.fillStyle = '#eab126';
  ctx.fillRect(0, hazardY, size, hazardH);
  ctx.fillStyle = '#14181f';
  const stripeW = Math.round(size * 0.045);
  for (let sx = -size; sx < size * 2; sx += stripeW * 2) {
    ctx.beginPath();
    ctx.moveTo(sx, hazardY);
    ctx.lineTo(sx + stripeW, hazardY);
    ctx.lineTo(sx + stripeW - hazardH, hazardY + hazardH);
    ctx.lineTo(sx - hazardH, hazardY + hazardH);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Ground-floor numbered rolling steel freight bay doors (01..04) + glowing sconce lamps
  const bayCount = 4;
  const bayStep = size / bayCount;
  const bayTop = Math.round(size * 0.65);
  const bayH = size - bayTop;

  for (let b = 0; b < bayCount; b++) {
    const bx = b * bayStep + bayStep * 0.14;
    const bw = bayStep * 0.72;

    // Door surround
    ctx.fillStyle = '#111722';
    ctx.fillRect(bx - 4, bayTop - 4, bw + 8, bayH + 4);
    ctx.fillStyle = '#2c3647';
    ctx.fillRect(bx, bayTop, bw, bayH);

    // Horizontal roll-up shutter slats
    for (let sy = bayTop + 6; sy < size; sy += 9) {
      ctx.fillStyle = 'rgba(0,0,0,0.34)';
      ctx.fillRect(bx, sy, bw, 2);
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      ctx.fillRect(bx, sy + 2, bw, 2);
    }

    // Glowing overhead loading bay lamp + warm light wash
    const lampW = bw * 0.34;
    const lampX = bx + (bw - lampW) * 0.5;
    ctx.fillStyle = '#ffe6a6';
    ctx.fillRect(lampX, bayTop - 12, lampW, 6);
    eCtx.fillStyle = '#ffbc4a';
    eCtx.fillRect(lampX, bayTop - 12, lampW, 6);

    // Crisp bay number plate
    ctx.fillStyle = '#f2b029';
    ctx.font = `800 ${Math.round(size * 0.042)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(`0${b + 1}`, bx + bw * 0.5, bayTop + bayH * 0.25);
  }

  return {
    warehouseFacadeMap: configureTexture(albedo, renderer, anisotropy, true),
    warehouseEmissiveMap: configureTexture(emissive, renderer, anisotropy, true),
  };
}

/**
 * PORT: Rich corrugated steel maritime shipping container texture + bump map.
 * Neutral light-grey calibrated so InstancedMesh instanceColor tints cleanly & vividly.
 */
function buildCorrugatedContainerTextures(
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): { containerMap: THREE.CanvasTexture; containerBumpMap: THREE.CanvasTexture } {
  const w = 512;
  const h = 256;
  const albedo = makeCanvas(w, h);
  const ctx = albedo.getContext('2d')!;
  const bump = makeCanvas(w, h);
  const bCtx = bump.getContext('2d')!;

  ctx.fillStyle = '#cfd4dc';
  ctx.fillRect(0, 0, w, h);
  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, w, h);

  // Crisp trapezoidal corrugated steel ribs
  const ribW = 14;
  for (let x = 14; x < w - 14; x += ribW) {
    const rGrad = ctx.createLinearGradient(x, 0, x + ribW, 0);
    rGrad.addColorStop(0.0, 'rgba(0,0,0,0.34)');
    rGrad.addColorStop(0.25, 'rgba(255,255,255,0.24)');
    rGrad.addColorStop(0.60, 'rgba(255,255,255,0.12)');
    rGrad.addColorStop(0.85, 'rgba(0,0,0,0.28)');
    rGrad.addColorStop(1.0, 'rgba(0,0,0,0.36)');
    ctx.fillStyle = rGrad;
    ctx.fillRect(x, 18, ribW, h - 36);

    const bGrad = bCtx.createLinearGradient(x, 0, x + ribW, 0);
    bGrad.addColorStop(0.0, '#2a2a2a');
    bGrad.addColorStop(0.28, '#e6e6e6');
    bGrad.addColorStop(0.72, '#dcdcdc');
    bGrad.addColorStop(1.0, '#2a2a2a');
    bCtx.fillStyle = bGrad;
    bCtx.fillRect(x, 18, ribW, h - 36);
  }

  // Heavy welded steel perimeter frame beams
  ctx.fillStyle = 'rgba(0,0,0,0.36)';
  ctx.fillRect(0, 0, w, 18);
  ctx.fillRect(0, h - 18, w, 18);
  ctx.fillRect(0, 0, 14, h);
  ctx.fillRect(w - 14, 0, 14, h);
  bCtx.fillStyle = '#f2f2f2';
  bCtx.fillRect(0, 0, w, 16);
  bCtx.fillRect(0, h - 16, w, 16);
  bCtx.fillRect(0, 0, 14, h);
  bCtx.fillRect(w - 14, 0, 14, h);

  // Corner lock castings
  ctx.fillStyle = 'rgba(20, 24, 30, 0.58)';
  for (const [cx, cy] of [
    [0, 0],
    [w - 22, 0],
    [0, h - 22],
    [w - 22, h - 22],
  ]) {
    ctx.fillRect(cx, cy, 22, 22);
  }

  // Subtle vertical rain & salt weathering streaks
  for (let i = 0; i < 30; i++) {
    const sx = hash2D(i, 3, 1601) * w;
    const sw = 4 + hash2D(i, 7, 1601) * 10;
    const g = ctx.createLinearGradient(sx, 16, sx, h - 16);
    g.addColorStop(0, 'rgba(30, 22, 18, 0.24)');
    g.addColorStop(0.5, 'rgba(30, 22, 18, 0.06)');
    g.addColorStop(1, 'rgba(20, 24, 28, 0.22)');
    ctx.fillStyle = g;
    ctx.fillRect(sx, 16, sw, h - 32);
  }

  // Crisp maritime container stencil logo & code blocks
  ctx.fillStyle = 'rgba(255,255,255,0.78)';
  ctx.fillRect(w - 132, 34, 96, 16);
  ctx.fillRect(w - 110, 58, 74, 10);
  ctx.fillRect(w - 92, 74, 56, 8);
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.font = '900 42px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('STRADA LINE', 40, h * 0.56);

  // Bottom caution chevron badge
  ctx.fillStyle = 'rgba(255, 220, 90, 0.72)';
  ctx.fillRect(36, h - 42, 44, 12);

  return {
    containerMap: configureTexture(albedo, renderer, anisotropy, true),
    containerBumpMap: configureTexture(bump, renderer, anisotropy, false),
  };
}

/**
 * PORT: Wet industrial harbor concrete quay apron texture with concrete slab seams & damp patches.
 */
function buildPortGroundTexture(
  size: number,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const p4 = (y * size + x) * 4;

      const fbm = periodicFbm(u, v, 5, 5, 4, 1709);
      const fine = hash2D(x, y, 1733);
      const su = (u * 4) % 1;
      const sv = (v * 4) % 1;
      const seam = su < 0.016 || su > 0.984 || sv < 0.016 || sv > 0.984 ? 0.52 : 1.0;
      const damp = smoothstep(0.46, 0.74, periodicFbm(u, v, 3, 3, 3, 1759));
      const wetMul = 1 - damp * 0.34;

      const r = (46 + (fbm - 0.5) * 18 + (fine - 0.5) * 8) * seam * wetMul;
      const g = (54 + (fbm - 0.5) * 18 + (fine - 0.5) * 8) * seam * wetMul;
      const b = (66 + (fbm - 0.5) * 20 + (fine - 0.5) * 8) * seam * wetMul;

      d[p4] = clampByte(r);
      d[p4 + 1] = clampByte(g);
      d[p4 + 2] = clampByte(b);
      d[p4 + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * SHARED: Sleek Motorsport Circuit Sponsor Advertising Ribbon (`STRADA GT`, `SOLARIS OIL`, `ALBA TIRES`, `VELOCE`, `CORSA`).
 */
function buildSponsorBannerTexture(
  definition: TrackDefinition,
  renderer: THREE.WebGLRenderer,
  anisotropy: number
): THREE.CanvasTexture {
  const w = 1024;
  const h = 192;
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d')!;

  const panels = [
    { bg: '#131824', accent: '#ef4436', text: 'STRADA GT', textCol: '#ffffff', sub: 'GRAND TOURING' },
    { bg: '#10243d', accent: '#f5982e', text: 'SOLARIS OIL', textCol: '#ffe9c4', sub: 'SYNTHETIC' },
    { bg: '#f0f2f5', accent: '#1f5cd1', text: 'ALBA TIRES', textCol: '#121826', sub: 'PRO GRIP' },
    { bg: '#b82422', accent: '#ffd24a', text: 'VELOCE', textCol: '#ffffff', sub: 'MOTORSPORT' },
    { bg: '#1b2029', accent: '#f0b62b', text: 'CORSA', textCol: '#f5f7fa', sub: 'ENGINEERING' },
  ];

  const pw = w / panels.length;
  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    const x0 = i * pw;

    ctx.fillStyle = p.bg;
    ctx.fillRect(x0, 0, pw + 1, h);

    // Sleek angled racing accent slash
    ctx.fillStyle = p.accent;
    ctx.beginPath();
    ctx.moveTo(x0, 0);
    ctx.lineTo(x0 + 26, 0);
    ctx.lineTo(x0 + 10, h);
    ctx.lineTo(x0, h);
    ctx.closePath();
    ctx.fill();

    // Top and bottom slim racing borders
    ctx.fillRect(x0, 0, pw, 10);
    ctx.fillRect(x0, h - 10, pw, 10);

    // Panel divider
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(x0 + pw - 2, 0, 2, h);

    ctx.fillStyle = p.textCol;
    ctx.font = 'italic 900 30px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.text, x0 + pw * 0.54, h * 0.44);

    ctx.fillStyle = p.accent;
    ctx.font = '700 14px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.fillText(p.sub, x0 + pw * 0.54, h * 0.72);
  }

  // Subtle top glossy highlight + slight trackside grime along bottom
  const sheen = ctx.createLinearGradient(0, 0, 0, h);
  sheen.addColorStop(0, 'rgba(255,255,255,0.14)');
  sheen.addColorStop(0.5, 'rgba(255,255,255,0)');
  sheen.addColorStop(
    1,
    definition.id === 'canyon' ? 'rgba(130, 56, 28, 0.25)' : 'rgba(0, 0, 0, 0.28)'
  );
  ctx.fillStyle = sheen;
  ctx.fillRect(0, 0, w, h);

  return configureTexture(canvas, renderer, anisotropy, true);
}

/**
 * SHARED: Ultra-soft radial Gaussian light halo sprite (zero hard box/polygon edges!).
 */
function buildLightHaloTexture(renderer: THREE.WebGLRenderer): THREE.CanvasTexture {
  const size = 256;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
  grad.addColorStop(0.14, 'rgba(255, 255, 255, 0.72)');
  grad.addColorStop(0.36, 'rgba(255, 255, 255, 0.24)');
  grad.addColorStop(0.68, 'rgba(255, 255, 255, 0.045)');
  grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  return configureTexture(
    canvas,
    renderer,
    1,
    true,
    THREE.ClampToEdgeWrapping,
    THREE.ClampToEdgeWrapping
  );
}

/**
 * SHARED: Ultra-soft feathered volumetric mist curtain texture (smooth Gaussian falloff to
 * 0.0 along ALL four edges so overhead lamp haze NEVER shows hard triangle lines!).
 */
function buildLightConeTexture(renderer: THREE.WebGLRenderer): THREE.CanvasTexture {
  const size = 256;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;

  for (let y = 0; y < size; y++) {
    // v = 0 at top (near lamp head), v = 1 at bottom (ground)
    const v = y / (size - 1);
    // Smooth fade-in right under fixture, soft exponential falloff downward, strict 0 at top & bottom
    const vertFade = smoothstep(0.0, 0.14, v) * Math.pow(1.0 - v, 1.85);
    // Beam spreads gently wider toward the bottom while staying safely inside [0..1]
    const sigma = 0.09 + v * 0.24;

    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      const dx = (u - 0.5) / sigma;
      const horizGauss = Math.exp(-0.5 * dx * dx);
      // Extra edge taper guarantees pure 0.0 at x=0 and x=size-1
      const edgeTaper = smoothstep(0.0, 0.14, u) * smoothstep(0.0, 0.14, 1.0 - u);
      const alpha = Math.max(0, Math.min(1, vertFade * horizGauss * edgeTaper));

      const p4 = (y * size + x) * 4;
      d[p4] = 255;
      d[p4 + 1] = 255;
      d[p4 + 2] = 255;
      d[p4 + 3] = clampByte(alpha * 255);
    }
  }
  ctx.putImageData(img, 0, 0);

  return configureTexture(
    canvas,
    renderer,
    1,
    true,
    THREE.ClampToEdgeWrapping,
    THREE.ClampToEdgeWrapping
  );
}

/**
 * Bakes a track-specific procedural PMREM environment map from a custom sky &
 * accent light mini-scene so metallic car paint, windshields, and wet tarmac
 * reflect authentic sky colors, sun/moon disc, and dock/alpine lights.
 */
function buildProceduralEnvMap(
  definition: TrackDefinition,
  renderer: THREE.WebGLRenderer
): THREE.WebGLRenderTarget {
  const atmo = definition.atmosphere;
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const sunDir = new THREE.Vector3(...atmo.sunDirection).normalize();

  const skyGeo = new THREE.SphereGeometry(40, 32, 20);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uTopColor: { value: new THREE.Color(atmo.skyTopColor) },
      uHorizonColor: { value: new THREE.Color(atmo.skyHorizonColor) },
      uBottomColor: { value: new THREE.Color(atmo.skyBottomColor) },
      uSunColor: { value: new THREE.Color(atmo.sunColor) },
      uSunDir: { value: sunDir },
      uSunPower: { value: definition.id === 'canyon' ? 4.4 : definition.id === 'pass' ? 2.6 : 1.5 },
      uIsPort: { value: definition.id === 'port' ? 1.0 : 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uTopColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uBottomColor;
      uniform vec3 uSunColor;
      uniform vec3 uSunDir;
      uniform float uSunPower;
      uniform float uIsPort;
      varying vec3 vDir;

      void main() {
        vec3 d = normalize(vDir);
        float y = d.y;
        vec3 col = y >= 0.0
          ? mix(uHorizonColor, uTopColor, pow(y, 0.54))
          : mix(uHorizonColor * 0.6, uBottomColor, pow(-y, 0.45));

        float sunDot = max(dot(d, normalize(uSunDir)), 0.0);
        col += uSunColor * pow(sunDot, 20.0) * uSunPower * 0.88;
        col += uSunColor * pow(sunDot, 200.0) * uSunPower * 3.4;

        // Tasteful dark-night warm sodium & deep maritime-blue harbor horizon bounce on Port
        if (uIsPort > 0.5) {
          float band = exp(-pow((y - 0.06) / 0.10, 2.0));
          float lamps = 0.5 + 0.5 * sin(atan(d.z, d.x) * 12.0);
          vec3 lampCol = mix(vec3(0.14, 0.48, 0.86), vec3(1.0, 0.58, 0.18), smoothstep(0.25, 0.75, lamps));
          col += lampCol * band * 0.92;
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  envScene.add(new THREE.Mesh(skyGeo, skyMat));

  const tempGeos: THREE.BufferGeometry[] = [skyGeo];
  const tempMats: THREE.Material[] = [skyMat];

  const cardSpecs: Array<{
    pos: [number, number, number];
    scale: [number, number, number];
    color: string;
    intensity: number;
  }> =
    definition.id === 'canyon'
      ? [
          { pos: [sunDir.x * 24, sunDir.y * 24, sunDir.z * 24], scale: [10, 9, 1], color: '#ffd088', intensity: 4.0 },
          { pos: [-sunDir.x * 24, 15, -sunDir.z * 24], scale: [18, 7, 1], color: '#9c8be0', intensity: 1.45 },
          { pos: [16, 8, -14], scale: [14, 5, 1], color: '#f29558', intensity: 1.35 },
        ]
      : definition.id === 'pass'
      ? [
          { pos: [sunDir.x * 24, sunDir.y * 24 + 3, sunDir.z * 24], scale: [16, 6, 1], color: '#ff9e6e', intensity: 2.8 },
          { pos: [14, 16, 16], scale: [18, 6, 1], color: '#7a94eb', intensity: 1.55 },
          { pos: [-16, 6, 14], scale: [8, 3, 1], color: '#ffbf58', intensity: 1.9 },
        ]
      : [
          // Balanced sodium-amber & deep harbor-cyan reflection strips (no chalky cyan glare!)
          { pos: [0, 15, 22], scale: [14, 2.4, 1], color: '#ffa83a', intensity: 2.6 },
          { pos: [20, 15, 6], scale: [12, 2.2, 1], color: '#389ee0', intensity: 2.0 },
          { pos: [-18, 14, -12], scale: [14, 2.4, 1], color: '#ff9e34', intensity: 2.4 },
          { pos: [6, 15, -22], scale: [12, 2.2, 1], color: '#45a8e6', intensity: 1.9 },
        ];

  for (const spec of cardSpecs) {
    const g = new THREE.PlaneGeometry(spec.scale[0], spec.scale[1]);
    const c = new THREE.Color(spec.color).multiplyScalar(spec.intensity);
    const m = new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(spec.pos[0], spec.pos[1], spec.pos[2]);
    mesh.lookAt(0, 0, 0);
    envScene.add(mesh);
    tempGeos.push(g);
    tempMats.push(m);
  }

  const envRT = pmrem.fromScene(envScene, 0.035);
  pmrem.dispose();
  for (const g of tempGeos) g.dispose();
  for (const m of tempMats) m.dispose();

  return envRT;
}

export async function generateTrackTextures(
  definition: TrackDefinition,
  renderer: THREE.WebGLRenderer,
  quality: QualityLevel,
  onProgress?: (stepLabel: string, ratio: number) => void
): Promise<TrackTextureSet> {
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const anisotropy = Math.min(maxAniso, quality === 'high' ? 16 : quality === 'medium' ? 8 : 2);
  const asphaltSize = quality === 'high' ? 1024 : 512;
  const auxSize = quality === 'low' ? 256 : 512;
  const envTexSize = quality === 'low' ? 256 : 512;

  onProgress?.('Генерация покрытия и микрорельефа асфальта', 0.08);
  await nextFrameYield();

  const { asphaltMap, asphaltNormalMap, asphaltRoughnessMap } = buildAsphaltTextures(
    definition,
    asphaltSize,
    renderer,
    anisotropy
  );

  onProgress?.('Отрисовка поребриков, обочин и разметки', 0.34);
  await nextFrameYield();

  const curbMap = buildCurbTexture(definition, auxSize, renderer, anisotropy);
  const shoulderMap = buildShoulderTexture(definition, auxSize, renderer, anisotropy);
  const chevronMap = buildChevronTexture(definition, auxSize, renderer, anisotropy);
  const startGridMap = buildStartGridTexture(auxSize, renderer, anisotropy);

  onProgress?.('Генерация PBR-текстур ландшафта и архитектуры', 0.62);
  await nextFrameYield();

  const sponsorBannerMap = buildSponsorBannerTexture(definition, renderer, anisotropy);
  const lightHaloMap = buildLightHaloTexture(renderer);
  const lightConeMap = buildLightConeTexture(renderer);

  const envMaps: EnvironmentTextureMaps = {
    sponsorBannerMap,
    lightHaloMap,
    lightConeMap,
  };
  const extraDisposable: THREE.Texture[] = [sponsorBannerMap, lightHaloMap, lightConeMap];

  if (definition.id === 'canyon') {
    const { sandstoneMap, sandstoneBumpMap } = buildStratifiedSandstoneTextures(
      envTexSize,
      renderer,
      anisotropy
    );
    const desertFloorMap = buildDesertFloorTexture(envTexSize, renderer, anisotropy);
    const guardrailMap = buildGuardrailTexture(renderer, anisotropy);
    envMaps.sandstoneMap = sandstoneMap;
    envMaps.sandstoneBumpMap = sandstoneBumpMap;
    envMaps.desertFloorMap = desertFloorMap;
    envMaps.guardrailMap = guardrailMap;
    extraDisposable.push(sandstoneMap, sandstoneBumpMap, desertFloorMap, guardrailMap);
  } else if (definition.id === 'pass') {
    const { alpineRockMap, alpineRockBumpMap } = buildAlpineRockTextures(
      envTexSize,
      renderer,
      anisotropy
    );
    const alpineFloorMap = buildAlpineFloorTexture(envTexSize, renderer, anisotropy);
    const pineFoliageMap = buildPineFoliageTexture(renderer, anisotropy);
    const { chaletFacadeMap, chaletEmissiveMap } = buildChaletFacadeTextures(
      envTexSize,
      renderer,
      anisotropy
    );
    const stoneGalleryMap = buildStoneGalleryTexture(renderer, anisotropy);
    envMaps.alpineRockMap = alpineRockMap;
    envMaps.alpineRockBumpMap = alpineRockBumpMap;
    envMaps.alpineFloorMap = alpineFloorMap;
    envMaps.pineFoliageMap = pineFoliageMap;
    envMaps.chaletFacadeMap = chaletFacadeMap;
    envMaps.chaletEmissiveMap = chaletEmissiveMap;
    envMaps.stoneGalleryMap = stoneGalleryMap;
    extraDisposable.push(
      alpineRockMap,
      alpineRockBumpMap,
      alpineFloorMap,
      pineFoliageMap,
      chaletFacadeMap,
      chaletEmissiveMap,
      stoneGalleryMap
    );
  } else {
    const { warehouseFacadeMap, warehouseEmissiveMap } = buildWarehouseFacadeTextures(
      envTexSize,
      renderer,
      anisotropy
    );
    const { containerMap, containerBumpMap } = buildCorrugatedContainerTextures(
      renderer,
      anisotropy
    );
    const portGroundMap = buildPortGroundTexture(envTexSize, renderer, anisotropy);
    envMaps.warehouseFacadeMap = warehouseFacadeMap;
    envMaps.warehouseEmissiveMap = warehouseEmissiveMap;
    envMaps.containerMap = containerMap;
    envMaps.containerBumpMap = containerBumpMap;
    envMaps.portGroundMap = portGroundMap;
    extraDisposable.push(
      warehouseFacadeMap,
      warehouseEmissiveMap,
      containerMap,
      containerBumpMap,
      portGroundMap
    );
  }

  onProgress?.('Запекание карты отражений неба (PMREM)', 0.88);
  await nextFrameYield();

  const envRT = buildProceduralEnvMap(definition, renderer);
  const envMap = envRT.texture;

  const allTextures: THREE.Texture[] = [
    asphaltMap,
    asphaltNormalMap,
    asphaltRoughnessMap,
    curbMap,
    shoulderMap,
    chevronMap,
    startGridMap,
    envMap,
    ...extraDisposable,
  ];

  onProgress?.('Текстуры трассы готовы', 1.0);

  const textureSet: TrackTextureSet = {
    asphaltMap,
    asphaltNormalMap,
    asphaltRoughnessMap,
    curbMap,
    shoulderMap,
    chevronMap,
    startGridMap,
    envMap,
    allTextures,
    dispose: () => {
      asphaltMap.dispose();
      asphaltNormalMap.dispose();
      asphaltRoughnessMap.dispose();
      curbMap.dispose();
      shoulderMap.dispose();
      chevronMap.dispose();
      startGridMap.dispose();
      for (const tex of extraDisposable) {
        tex.dispose();
      }
      envRT.dispose();
    },
  };

  ENV_TEXTURE_REGISTRY.set(textureSet, envMaps);
  return textureSet;
}
